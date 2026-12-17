# 后台字幕与翻译引擎（Daily Listening 2.0）

这个引擎把“播放器驱动”的处理流程，改成了“云端任务驱动”：

用户导入节目后，引擎独立完成以下工作，不需要打开播放器，也不需要点击任何按钮：

- 获取英文字幕
- 补齐字幕缺口
- 翻译整集

关闭 PWA、锁屏或切换节目，都不会中断这些工作。下次打开节目时，应用会先读本地缓存，再自动同步云端的增量结果。

代码位置：

- 引擎 Worker：`app/engine/`
- 前端接入：`app/src/lib/engine-client.ts`、`app/src/hooks/useEngineEpisode.ts`
- Pages 同源代理：`app/functions/api/engine/[[path]].ts`
- 共享协议：`app/shared/engine-protocol.ts`

## 架构

```
PWA ── /api/engine/* ──▶ Pages Function（只转发）──服务绑定 ENGINE──▶ Worker daily-listening-engine
                                                                       │ 路由与校验，CPU 很轻
                                                                       ▼
                         ┌──────────── EpisodeEngine（每个节目一个 Durable Object，SQLite 存储）────────────┐
                         │ 字幕：原生 YouTube ─┬─ Apify zinin ─ Apify codespace     播客：RSS 文稿 → 缺口 ASR     │
                         │                    └─ 简介中的官方文稿（Lex Fridman、VTT/SRT 链接，验证同一集）       │
                         │ 标准化 → 句子切分 → 覆盖区间 → 字幕版本（rev）                                       │
                         │ 翻译：P0..P4 优先级选批 → 并行通道（lane） → 校验 → 按批次落盘 → 定向修复             │
                         │ 定时器（alarm）：重试、轮询 Apify、补派通道、同步 D1 索引                              │
                         └──────────────────────────────────────────────────────────────────────────────────┘
                              │ 全局 ProviderGate（单个 DO）：启动速率、在途并发（AIMD 自适应）、各类预算
                              │ Queue daily-listening-lanes：分发并行通道（每条消息 = 一个通道）
                              │ D1：跨节目索引、费用流水（定时补偿用）
                              │ R2 engine/v1/<节目>/：原始来源、每个字幕版本、最终双语成果
                              │ Cron */2：唤醒长时间没有心跳的未完成节目
```

### 和原方案的区别，以及理由

| 原方案 | 实际实现 | 理由 |
|---|---|---|
| D1 作为任务真实状态，Queue 投递每个任务 | **每个节目一个 Durable Object**，SQLite 保存该节目的任务、字幕版本和译文，作为真实状态；D1 只做跨节目索引；Queue 只用来分发并行通道 | 1）实测 Workers Free 计划下，普通 Worker / Pages Function 在 CPU 超过约 10 ms 时会被随机杀掉（错误码 1102），线上翻译流截断和导入 503 都是这个原因。Durable Object 每次请求或定时器有 30 秒 CPU，实测 20 秒计算也没被杀。2）同一节目的字幕版本和译文在同一个单线程对象里原子更新，不需要 D1 租约、Outbox 和消息去重三层机制，就能避免竞态。3）DO 定时器会持久保存并自动重试，相当于自带“任务过期补偿” |
| 每个翻译批次一条 Queue 消息 | 一条消息 = 一个通道，通道内最多 5 个批次并行，跑满 9 分钟后交给新通道接力。消息 30 秒还没送达、节目又没有运行中的通道时，由节目自己的定时器直接运行这个通道 | Free 计划 Queue 每天只有 1 万次操作；每次调用最多 6 个并发出站连接；Queue 消费者的并发是自动扩缩的，起步慢 |
| 每行译文一行存储 | 每个已提交批次存一行 JSON（`trc` 表） | Free 计划 DO 存储按写入行数计费（全账户每天 10 万行，和用户的其他应用共享）。按批次存储，写入行数降为原来的约 1/20 |

## 字幕流程

YouTube 视频按下面的顺序处理：

1. **原生路径**：用 InnerTube ANDROID 客户端和网页播放器请求，取完整的 timedtext 字幕轨。
2. **被 YouTube 机器人检查拦截时**：最多重试 3 次（共约 4 秒）。第一次被拦就并行启动 Apify 主用 Actor，原生先成功就中止 Apify。
3. **Apify 主用失败时**：改用备用 Actor。
4. **还没有完整字幕时**：如果简介里有官方文稿链接（Lex Fridman 的逐段文稿，或 VTT/SRT 文件），就去取。会按“开头、中间、结尾三个窗口的词汇重合度”和时长核对，确认是同一集。
5. **都失败时**：标为“暂时无法获取”。之后按 15 分钟、30 分钟……最长 6 小时的间隔自动重试，最多重试 8 次。

**结论的可信度**：只有原生路径和 Apify 都确认，才标记“没有英文字幕”或“视频不可用”。Apify 主用 Actor 对这类状态行不收费。

播客按下面的顺序处理：

1. 优先用 RSS `<podcast:transcript>`（VTT/SRT/JSON）。如果导入时没带文稿链接，会重新读取 RSS，按音频地址匹配对应的一集。
2. 文稿时间轴明显超出音频时长，说明是另一个剪辑版本，直接拒绝。只有纯文本的文稿进入阅读模式（`unaligned`），不伪造时间轴。
3. 没有文稿，或有缺口时，对可以按字节范围读取的 MP3 做**缺口 ASR**（下一节）。

### 标准化（`lib/captions.ts`）

**句子切分**

- 按标点切成句子，处理缩写（Dr.、U.S.、e.g. 等）。
- 说话人切换标记（`>>`、行首 `-`）会变成 `turn` 标志，不留在正文里。
- 过长的句子在逗号或连词处断开，每句不超过 240 字符、18 秒。
- 没有标点的旧式自动字幕改为按停顿和长度切分。
- 实测 13 个长视频：84–96% 的句子以标点结尾，词数保留约 98.5%，缺少的就是那些说话人标记。

**清理**

- 去掉滚动字幕重复的前缀和完全重复的行。
- 重叠的显示窗口截到下一句开始。
- `[Music]` 之类不算正文，但计入覆盖范围。

**稳定 ID**

- 句子 ID 由“起始时间（0.1 秒精度）+ 文本”算出哈希。
- 字幕局部修正后，没有变化的句子 ID 不变，已有译文继续有效。
- 只要任何文本或时间有变化，字幕版本 `rev` 就会变。

### 覆盖区间

用“已覆盖区间”和“缺失区间”描述一集的字幕，而不是只看“最后一句的时间”。

- 完整字幕轨内部的空白算静音，不算缺失。
- 如果字幕在密集说话中途结束，离片尾还有超过 max(10 分钟, 12%) 的时间，就标为疑似截断，然后找第二个来源确认。两个独立来源在同一处结束，说明片尾本来就没有人说话。
- 部分来源（例如 ASR 窗口）只为自己实际包含的区间担保。
- 不完整的字幕永远不会标记为 `complete`。整集进度 `episodeRatio` 等于“英文覆盖率 × 已翻译比例”。

### 缺口 ASR（`lib/asr.ts`）

只对缺失的区间做识别：

- 用一次 64 KiB 的 Range 请求读取 ID3、第一帧和 Xing/Info 头，建立“时间 ↔ 字节”映射（CBR 是精确的，VBR 用 Xing 的 TOC 表）。
- 每个窗口 150 秒，前后各重叠 2 秒，取完整的 MP3 帧，交给 Workers AI Whisper（`whisper-large-v3-turbo`）。
- 只保留中点落在窗口内的句子，用于去重。
- 离播放位置最近的窗口优先识别，每个窗口识别完立刻落盘、更新字幕版本。
- 跟踪重定向最多 10 跳（The Daily 有 6 跳），之后直接复用最终的 CDN 地址；地址过期时重新走一遍重定向链。
- 文件大小或 ETag 变化，说明音频换了版本：重新探测，不混用两个时间轴。
- 不支持 Range 或不是 MP3 的音源会明确标记原因，不无限重试。本地导入的音频仍然在设备上处理。

## 翻译流程（`lib/translate.ts`、`episode.ts`）

**优先级**

| 级别 | 内容 |
|---|---|
| P0 | 播放位置所在句和后面 2 句 |
| P1 | 接下来 30 秒 |
| P2 | 接下来 5 分钟 |
| P3 | 整集其余部分，从播放位置往后，再回到开头 |
| P4 | 定向修复 |

没有播放器时，从头按顺序翻译。上报播放位置时，P0 批次会在这次请求里直接执行，不经过队列。

**分批**

- 只把连续、未翻译的句子组成一批；遇到超过 6 秒的停顿就断开，保持一个语义段落。
- 每批字符数：P0 约 320，P1 约 900，后台 = min(1800, max(700, 剩余字符数 / 12))。短节目拆得更细，以提高并行度。
- 已经失败过的句子会用更小的批次重试（3 句，然后 1 句），用来隔离出问题的那一句。

**上下文**

每批包含：

- 节目标题
- 前后各 2 句英文
- 说话人切换标志
- 本批会用到的术语（最多 30 条）

本地编号从 1 开始，减少 token 并降低错位的可能。

**术语表**

节目有超过 120 句时，从全文统计反复出现的专有名词（人名、机构、驼峰式品牌名、缩写），用一次请求生成统一的中文译名，与第一批翻译并行，不阻塞。

**输出协议**

模型以流式 JSON Lines 输出 `{"i":n,"zh":"…"}`，每完成一行就校验。

- 未知编号、重复编号、非中文的整句会被丢弃。
- 数字、简短的专有名词、语气词按规则接受。
- 连接断开时，已收到的行会保留，只重试缺失的行。

**质量检查**

不对每一行都再调用一次大模型审核，只做低成本的规则检查：

- 漏译（中英文长度比过低）
- 英文残留
- 数字不一致（“一些”不能当作 1,200）
- 术语不一致
- 相邻两行译文完全相同（疑似错行）

被标记的行会定向修复一次，只有新结果干净才替换。

**存储**

每个已提交批次存一行。客户端用 `since=<seq>` 拉取增量，已提交的结果永远不会被删除。

### 并发与额度（`gate.ts`）

ProviderGate 分别控制三种限制：

| 限制 | Ling 的设置 |
|---|---|
| 请求启动速率（令牌桶） | 2 次/秒，即百灵官方 API 的全局上限 |
| 在途请求数 | 从 12 开始，范围 3–20 |
| 花费预算 | 日 token、Apify 月度美元、ASR 日秒数、单集美元、每日新节目数 |

在途请求数按 AIMD 自适应：

- 连续成功：+1
- 收到 429：乘以 0.75，并按 `Retry-After` 冷却
- 单位字符延迟恶化到基线的 2.2 倍：−1
- 超时或 5xx：−1

后台任务不能占用最后 2 个在途名额，留给 P0/P1。紧急请求被拒后的 1 秒内，后台请求也会让行。所有节目、通道和设备共用这一个 Gate。
同一优先级内，空出的名额优先给当前占用名额最少的节目，避免短节目被长节目的大量批次压在后面。
等待名额的调用在 Gate 内部排队（先按优先级，再按到达顺序），不轮询：每次获取名额只算 1 次 DO 请求。

**备用模型**：Workers AI `llama-3.3-70b-instruct-fp8-fast`，只在以下情况使用：

- 主模型鉴权或额度出错
- 主模型连续 6 次 5xx 或超时（切换 3 分钟后再试主模型）
- P0/P1 连续失败 2 次
- 某一行连续失败 5 次

备用模型受每日 1.5 万字符预算限制（Free 计划每天只有 1 万 Neurons，还要留给 ASR）。Workers AI 返回额度用完时，当天的备用和 ASR 预算对所有节目关闭，ASR 窗口等到 UTC 0 点后自动继续，不会标为失败。

## 接口

| 方法 | 路径（PWA 经 `/api/engine` 访问） | 说明 |
|---|---|---|
| POST | `/v1/episodes` | `{kind:'youtube', videoId}` 或 `{kind:'podcast', audioUrl, feedUrl?, transcriptUrl?}`。幂等，同一内容得到同一个 ID（`yt_<id>` / `pod_<hash>`） |
| GET | `/v1/episodes/:id/state?since=&rev=` | 进度、覆盖区间、自 `since` 之后的译文；字幕版本变化时返回完整字幕或增量（`cueDelta`） |
| POST | `/v1/episodes/:id/playhead` | `{t, since, rev}`，只是优先级提示，P0 批次在这次请求里执行，并返回增量 |
| POST | `/v1/episodes/:id/interest` | `{active:false}`，这台设备删除了节目；没有设备再需要它时，取消未完成的任务，保留已有成果 |
| POST | `/apify/webhook?secret=…&ep=…&nonce=…` | Apify 回调，只当作提示 |
| GET/POST | `/v1/admin/*`（Bearer `ADMIN_TOKEN`） | `episodes`、`costs`、`gate`、`episodes/:id/{debug,kick,retry,fault,selftest}` |

## 配置

不含密钥的配置写在 `app/engine/wrangler.jsonc` 的 `vars` 里：

- 模型：`TRANSLATION_MODEL`（默认 `Ling-3.1-flash`，理由见测试报告）、`FALLBACK_MODEL`
- 速率：`LING_RPS`、`LING_START_INFLIGHT`、`LING_MAX_INFLIGHT`
- Apify：`APIFY_PRIMARY_ACTOR_ID`、`APIFY_FALLBACK_ACTOR_ID`、`APIFY_MAX_RUN_COST`、`APIFY_MONTHLY_BUDGET`
- 预算：`AI_DAILY_TOKEN_BUDGET`、`FALLBACK_DAILY_CHAR_BUDGET`、`ASR_DAILY_SECONDS`、`EPISODE_MAX_COST_USD`、`DAILY_MAX_EPISODES`
- 并行：`BACKGROUND_BATCH_CHARS`、`LANE_CONCURRENCY`、`MAX_LANES`

密钥用 `npx wrangler secret put <名称> -c engine/wrangler.jsonc` 设置：

- `LING_API_KEY`
- `APIFY_API_TOKEN`
- `APIFY_WEBHOOK_SECRET`
- `ADMIN_TOKEN`

它们只存在 Worker 的 Secret 里，不进仓库，不写入日志，也不会返回给前端。

## 部署与回滚

- **首次部署**（已完成）：在 `app/` 下执行 `npm run engine:deploy`，包括 D1 迁移和 Worker 部署，然后设置上面的 4 个密钥。
  D1 `daily-listening-engine`、Queue `daily-listening-lanes` 和 `daily-listening-lanes-dlq` 已经创建。
- **CI**：推送到 `main` 时，先部署引擎，再部署 Pages（Pages 通过服务绑定 `ENGINE` 调用引擎）。
  GitHub 的 `CLOUDFLARE_API_TOKEN` 需要 Workers Scripts、D1、Queues 的编辑权限；缺少权限时引擎这一步会失败，但不会阻断 Pages 发布。
- **回滚**：
  - 前端：回滚 Pages 部署，或 revert 本次合并。旧客户端不调用 `/api/engine`，旧接口全部保留。
  - 新客户端遇到引擎不可用（503、网络错误）时，会自动退回原来的应用内流程（`startBackgroundProcessing` → 旧的字幕获取或 `translationScheduler`）。
  - 引擎：`npx wrangler rollback -c engine/wrangler.jsonc`。
  - 数据：不会改写或删除已有的 IndexedDB 数据；新增的字段只追加，Dexie 版本号不变。
- **历史数据兼容**：
  - 旧的已导入节目在第一次打开时自动登记到引擎。
  - 本地字幕和引擎字幕不一致（缺少 `cid`）时，会整体换成引擎版本；已有译文按英文哈希继续匹配。
  - 引擎已接管的节目，不会再被旧流程写入字幕。

## Free 计划的限制与建议

账户目前是 **Workers Free**。实测会影响本系统的限制：

1. **CPU 限制**：普通 Worker / Pages Function 超过约 10 ms CPU 会被随机杀掉。引擎把所有重计算放进 Durable Object 来避开这个问题，但原有的 Pages 接口（旧的 `translate-podcast`、`youtube/import`）在长内容上仍然会偶发 `1102`。
2. **DO 存储与请求**：全账户每天 10 万行写入、500 万行读取、10 万次 DO 请求，**和账户里的 mynotion 等应用共享**。超过任何一项，Cloudflare 会拒绝全账户的 DO 操作，直到 UTC 0 点（2026-12-16 测试中真的发生过一次，见测试报告第 9 节）。
   - 31 集矩阵实测：约 55 小时内容写入约 4.4 万行，即每小时内容约 800 行。之后去掉了通道心跳和多余的计数器写入，预计降到约 1/3（未实测）。
   - 每个节目的 DO 有存储熔断（`lib/guard.ts`）：每分钟存储调用超过 3 万次就判定为空转，暂停该节目并返回 503，客户端退回应用内流程。
3. **Workers AI**：每天 1 万 Neurons。实测识别 6,533 秒音频后就返回“额度已用完”，所以 ASR 每天限 5,000 秒（约 83 分钟），备用翻译限 1.5 万字符。DeepSeek 等更强的模型 Free 计划不能用。
4. **Queue**：消息只保留 24 小时，每天 1 万次操作。

**建议升级 Workers Paid（$5/月）**。这些限制都会解除，不需要改代码：

- CPU 变为 30 秒，并且可以配置
- DO 存储额度提高到每月 5,000 万行写入
- 原有 Pages 接口不再出现 `1102`
- 可以选用更多 Workers AI 模型作为备用
