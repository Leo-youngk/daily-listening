# Cloudflare Pages 部署指南（每日听力）

项目已完成全套 **Cloudflare Pages + Pages Functions + Workers AI + R2** 适配，所有后端接口均已以零 Node 依赖的边缘函数实现于 `app/functions/` 下：

- `/api/lookup` — 上下文点词判义（优先 Gemini REST / 自动兜底 Workers AI + 本地 ECDICT 分片）
- `/api/ai/explain-sentence` — 长难句流式语法拆解与意译
- `/api/ai/extract-vocab` — 英文书章节高价值词汇提取
- `/api/ai/transcribe-podcast` — 外部播客双语字幕与时间轴生成（默认 Workers AI Whisper 识别 + Ling-3.1-flash 中文翻译）
- `/api/ai/translate-podcast` — 已有英文字幕直接补译中文，复用原有时间轴，仅发送缺失中文的句子
- `/api/podcasts/search` — 站内播客直搜（Apple Podcasts 目录 + 30 分钟边缘缓存）
- `/api/podcasts/feed` — Apple Podcasts / RSS / Atom / 直链解析（15 分钟边缘缓存）
- `/api/podcasts/audio-proxy` — CORS-Safe + Range 206 流式音频代理
- `/api/youtube/import` — YouTube 视频链接解析与原生英中双语字幕提取（30 分钟边缘缓存）
- `/audio/[[path]]` — R2 同源音频与原声切句读取

---

## 方式一：命令行一键部署（最快捷）

1. 登录 Cloudflare 账号并创建 R2 桶（如尚未创建）：
   ```bash
   npx wrangler login
   npx wrangler r2 bucket create daily-listening-audio
   ```

2. 构建前端并同步词典/节目数据：
   ```bash
   npm ci
   npm run build
   python3 scripts/sync_dist.py
   ```

3. 部署到 Cloudflare Pages（会自动读取 `app/wrangler.jsonc` 并编译 `app/functions/`）：
   ```bash
   cd app
   npx wrangler pages deploy dist --project-name=daily-listening --branch=main
   ```

---

## 方式二：GitHub Actions 自动部署

1. 使用 Cloudflare Pages 的 Direct Upload 项目 `daily-listening`。仓库的 GitHub Actions 从根目录安装依赖，并在 `app/` 下发布静态产物和 Functions。

2. 在 Pages 项目 **Settings → Bindings** 中确认绑定（使用 `wrangler.jsonc` 部署时会自动同步）：
   - **Workers AI**：变量名 `AI`
   - **R2 Bucket**：变量名 `AUDIO` → 指向 `daily-listening-audio`

3. 服务端翻译凭据使用 Pages Secret `LING_API_KEY`，生产和预览环境分别保存。接口 `https://api.ant-ling.com/v1` 和模型 `Ling-3.1-flash` 已内置，使用者无需在应用中配置。不要把密钥放进源码、`vars` 或 `VITE_*` 环境变量。
   - 新版客户端在「我的 → AI 模型」默认选择官方 `Ling-3.2-air`，可切回原有配置或选其他已启用的官方模型；旧客户端仍按原有配置运行。官方型号和固定地址参考[百灵官方接口](https://developer.ant-ling.com/zh-CN/docs/api-reference/chat/openai)。
   - 原翻译服务指向第三方时，若要使用百灵官方网关，请另设专用 Pages Secret `LING_OFFICIAL_API_KEY`。已走官方默认地址的 `LING_API_KEY` 不需要迁移。可选配置 `LING_OFFICIAL_MODELS` 可逗号分隔增加官方文本模型 ID。型号设置只保存在此设备，不包含密钥；用户输入不会改写服务端地址。
   - 显式选择官方模型时，错误会提示切换配置，不会自动换模型。新客户端的默认选项仅在未绑定官方密钥时保留原配置。已生成的字幕与数据不会因选型变化重写。页面内「测试连接」使用一条不含个人信息的示例句，不走字幕缓存。
   - 字幕翻译关闭深度思考，按最多 24 句 / 6000 字符分批，最多两批并发，按原句编号校验中文。漏句只补译缺失部分，失败后回退 Workers AI。
   - 完整的 Ling 翻译批次在边缘缓存 7 天，客户端继续保存生成后的字幕。超过 120 句的识别结果也会完整分批翻译。
   - 音频识别仍使用 Workers AI 绑定 `AI`，单次音频 14 MB 限制仍保留。Ling 是文本翻译模型，不直接接收音频。

   以下 Gemini Secrets 为可选的兼容功能：
   - `GEMINI_API_KEY`：你的 Gemini API Key（配置后长难句拆解与查词优先使用 Gemini，未配置 Ling 时也支持 Gemini 多模态播客转写，不配置也能通过 Workers AI 免 Key 开箱运行）
   - `GEMINI_MODEL`（可选）：默认 `gemini-2.5-flash`

4. 如果使用仓库自带的 `.github/workflows/deploy.yml` 自动部署，只需在 GitHub 仓库 Secrets 中配置：
   - `CLOUDFLARE_ACCOUNT_ID`
   - `CLOUDFLARE_API_TOKEN`（需具备 Cloudflare Pages Edit 权限）

---

## 后台字幕与翻译引擎（Worker `daily-listening-engine`）

导入节目后的字幕获取、整集翻译和缺口 ASR 在独立的 Worker 里运行（每个节目一个 Durable Object），Pages 通过服务绑定 `ENGINE` 访问它（`/api/engine/*`）。详细说明见 [docs/engine/README.md](docs/engine/README.md)。

1. 资源（已在当前账户创建）：D1 `daily-listening-engine`、Queue `daily-listening-lanes` 与死信队列 `daily-listening-lanes-dlq`、R2 `daily-listening-audio`（前缀 `engine/v1/`）。
2. 部署：在 `app/` 下执行 `npm run engine:deploy`（先做 D1 迁移，再部署 Worker）。
3. Worker Secrets（`npx wrangler secret put <名称> -c engine/wrangler.jsonc`）：`LING_API_KEY`、`APIFY_API_TOKEN`、`APIFY_WEBHOOK_SECRET`、`ADMIN_TOKEN`。
4. GitHub Actions 会先部署引擎再部署 Pages。仓库 Secret `CLOUDFLARE_API_TOKEN` 需要额外具备 Workers Scripts、D1、Queues 的编辑权限；权限不足时引擎这一步失败，但不阻断 Pages 发布。
5. 回滚：`npx wrangler rollback -c engine/wrangler.jsonc`。引擎不可用时，新客户端自动退回原来的应用内流程。

---

## 线上验收检查清单

部署完成后访问你的 `*.pages.dev` 或自定义域名，验证以下接口返回 200：
- `/data/manifest.json`
- `/api/podcasts/search?q=BBC`
- `/api/youtube/import?url=https://www.youtube.com/watch?v=arj7oStGLkU`
- 在 iPhone 17 Pro / iPhone 18 Pro Max 的 Safari 中点击「分享 → 添加到主屏幕」，即可作为全屏原生风格 PWA 使用。
