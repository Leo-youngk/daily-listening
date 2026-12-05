# Cloudflare Pages 部署指南（每日听力）

项目已完成全套 **Cloudflare Pages + Pages Functions + Workers AI + R2** 适配，所有后端接口均已以零 Node 依赖的边缘函数实现于 `app/functions/` 下：

- `/api/lookup` — 上下文点词判义（优先 Gemini REST / 自动兜底 Workers AI + 本地 ECDICT 分片）
- `/api/ai/explain-sentence` — 长难句流式语法拆解与意译
- `/api/ai/extract-vocab` — 英文书章节高价值词汇提取
- `/api/ai/transcribe-podcast` — 外部播客双语字幕与时间轴生成（Gemini 多模态 / Workers AI Whisper + Llama 3.3 双引擎）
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
   cd app
   npm install
   npm run build
   cd ..
   python3 scripts/sync_dist.py
   ```

3. 部署到 Cloudflare Pages（会自动读取 `app/wrangler.jsonc` 并编译 `app/functions/`）：
   ```bash
   cd app
   npx wrangler pages deploy dist --project-name=daily-listening --branch=main
   ```

---

## 方式二：GitHub Actions / Cloudflare Dashboard 自动部署

1. 在 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → 关联你的 Git 仓库：
   - **Root directory**：`app`
   - **Build command**：`npm run build && python3 ../scripts/sync_dist.py`
   - **Build output directory**：`dist`

2. 在 Pages 项目 **Settings → Bindings** 中确认绑定（使用 `wrangler.jsonc` 部署时会自动同步）：
   - **Workers AI**：变量名 `AI`
   - **R2 Bucket**：变量名 `AUDIO` → 指向 `daily-listening-audio`

3. （可选，强烈推荐）在 **Settings → Variables and Secrets** 中添加 Secret：
   - `GEMINI_API_KEY`：你的 Gemini API Key（配置后长难句拆解、多模态播客转写与查词会自动升级为 Gemini，不配置也能通过 Workers AI 免 Key 开箱运行）
   - `GEMINI_MODEL`（可选）：默认 `gemini-2.5-flash`

4. 如果使用仓库自带的 `.github/workflows/deploy.yml` 自动部署，只需在 GitHub 仓库 Secrets 中配置：
   - `CLOUDFLARE_ACCOUNT_ID`
   - `CLOUDFLARE_API_TOKEN`（需具备 Cloudflare Pages Edit 权限）

---

## 线上验收检查清单

部署完成后访问你的 `*.pages.dev` 或自定义域名，验证以下接口返回 200：
- `/data/manifest.json`
- `/api/podcasts/search?q=BBC`
- `/api/youtube/import?url=https://www.youtube.com/watch?v=arj7oStGLkU`
- 在 iPhone 17 Pro / iPhone 18 Pro Max 的 Safari 中点击「分享 → 添加到主屏幕」，即可作为全屏原生风格 PWA 使用。
