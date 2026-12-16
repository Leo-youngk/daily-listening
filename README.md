# 每日听力

面向 iPhone 的 PWA：**听英语学习播客 + 背六级单词**，两件事做成一个循环：

- **背的时候在听**：每个六级词都用节目里的一句真人原声来背（FSRS 间隔重复，Anki 同款算法）。
- **听的时候在背**：字幕里高亮你正在学的词、虚线标出没学过的六级新词；点词看本句义，一键加入复习。
- **听完的时候在背**：「本集词汇」列出节目官方重点词和本集的六级词，一次勾完"认识/不认识"。

## 节目

按大众口碑与六级适配度挑的三档，均有免费官方全文稿：

| 节目 | 期数 | 单集 | 语速 | 特点 |
|---|---|---|---|---|
| BBC 6 Minute English | 100 | 6 分钟 | ~151 wpm（六级听力 140–160） | 双人对话，每期官方重点词 6 个 |
| English Learning for Curious Minds | 50 | ~22 分钟 | ~125 wpm | 历史、科学、人物故事 |
| Thinking in English | 50 | ~25 分钟 | ~125 wpm | 时事、社会、文化；每期官方词表 |

中文字幕为 Gemini 机器翻译（界面有标注）。素材仅用于个人学习。

## 目录结构

```
├── app/                  # 前端（Vite + React + TS + Tailwind + PWA），Cloudflare Pages
│   ├── functions/api/    # 点词查本句义（Workers AI）
│   └── src/
│       ├── lib/srs.ts    # FSRS 调度（ts-fsrs）
│       ├── lib/db.ts     # 卡片与复习日志（IndexedDB / Dexie）
│       └── pages/        # 节目（首页）/ 单词 / 我的 / 复习 / 播放
├── scripts/              # 数据管线（Python），见 scripts/README.md
└── public/
    ├── data/             # manifest.json + 每集逐句双语 JSON（含词级时间轴）
    ├── wordbook/         # 六级词表、每集六级词索引
    ├── examples/         # 每个六级词的原声例句索引
    ├── dict/             # 本语料精简离线词典（ECDICT）
    └── covers/           # 封面
```

音频（`public/audio`）与切句原声不进仓库，存 Cloudflare R2，经 Pages Functions 的 `/audio/*`（`app/functions/audio`）同源提供；本地 `npm run dev` 由 `vite.config.ts` 映射到本机文件。

收听时自动在后台保存音频，播放缓冲不足时暂停保存，把带宽优先给播放器。音频按 2 MB 片段持久存储，中断、换集或关闭 App 后，已存片段可以继续使用；完整保存后，重播与拖动进度直接从本地读取，也可断网收听。首次收听无需等整集下载完成。

自动缓存上限 1 GB，空间不足时清理最早的自动缓存。在播放设置中手动下载或点「保留」的音频不参与自动清理；「我的 → 离线音频」可以删除。清除资源缓存、更新版本会保留音频。旧的整集下载继续兼容。

音频字节处理在 `audio-download.worker.ts` 中执行；`src/sw.ts` 根据原生媒体的 Range 请求只读取对应片段。启动只校验音频索引，不预热所有整集到界面内存。

节目、单词与我的三个标签页保留各自的搜索、筛选、展开数量和滚动位置，隐藏页面暂停效果订阅。文稿手动回看后保持位置，点「回到当前句」恢复跟随；拖动进度仍在松手时只跳转一次。

主题在首屏绘制前恢复，浅色、深色与跟随系统共用根节点状态；键盘和地址栏改变可视区域时，页面外壳与底部面板同步调整。轻量性能采样每 30 秒及离开页面时批量发送到 `/api/ui-metrics`，在 Pages 实时日志中查找 `ui-performance` 可查看操作绘制延迟、滚动长帧和主线程长任务。日志只包含版本、页面类别、主题和汇总数字，不包含单词、文稿、搜索内容或完整地址；这不是历史日志存储，也不是完整的 INP 指标。

根画布与浏览器主题元信息在首屏、切换主题、前台恢复时一起同步。手动选择另一种外观后，先保存播放进度与设置，待新底色绘制后自动刷新一次，以更新 iOS 缓存的系统栏底色；仍停留在外观页，音频按现有启动规则暂停、进度保留。重复选择同一项、启动恢复和系统主题变化不触发刷新，写入失败也不刷新。iOS 主屏幕应用的原生状态栏仍需真机验收。竞品对照、已实施修复与下一轮交互方案见 [体验审查与改进顺序](docs/ux-audit-2026-10-22.md)。

导入内容的普通点词释义使用 ECDICT 静态词典，不自动调用模型。「结合原句解释」按需调用 AI 并缓存结果。现成的本句解释也会直接复用。

首次开发、测试或构建会自动下载固定版本的 ECDICT，生成按需加载的英汉词典分片。浏览器仅下载点到的分片，已读取的分片会缓存供离线使用。词典由 `scripts/build_lexicon.py` 生成，来源版本和 MIT 许可证随产物一起发布。

## 开发

```powershell
npm ci
npm run dev                         # Express + Vite，素材由 public 提供
npm run dev --workspace=app         # 仅前端
npm test                            # 含 FSRS / IndexedDB（fake-indexeddb）测试
```

## 部署

推到 `main` 由 GitHub Actions 校验数据、类型检查、测试、构建并部署到 Cloudflare Pages，之后跑线上验收
（`scripts/verify_deploy.py`，会先等生产域名切到本次提交再验）。音频由 `scripts/deploy_audio_r2.py` 上传 R2，不需要单独部署。

导入节目的字幕获取、整集翻译和缺口 ASR 由独立的后台引擎 Worker `daily-listening-engine`（`app/engine/`）完成，不依赖播放页是否打开。CI 会先部署引擎，再部署 Pages。
架构、接口、配置和回滚方法见 [docs/engine/README.md](docs/engine/README.md)，测试结果见 [docs/engine/test-report.md](docs/engine/test-report.md)。

## 数据安全

学习记录（单词卡片、复习日志）只存在本机 IndexedDB。换手机或删除主屏 App 前，在「我的 → 学习记录」导出备份。

词典与六级词表基于 ECDICT（MIT License）。
