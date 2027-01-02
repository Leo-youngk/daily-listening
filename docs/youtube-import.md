# YouTube 导入与字幕修复

## 开源实现参考

- [NewPipeExtractor / YoutubeSearchExtractor](https://github.com/TeamNewPipe/NewPipeExtractor/blob/dev/extractor/src/main/java/org/schabi/newpipe/extractor/services/youtube/extractors/YoutubeSearchExtractor.java)：分别处理搜索查询、内容类型和视频结果收集。我们的搜索保留视频 ID、标题、频道、时长，排除频道、广告和直播，直接进入现有导入流程。采用原站结构化 JSON 提取，未复制 Java 实现。
- [Invidious / Search API](https://github.com/iv-org/invidious/blob/master/src/invidious/routes/api/v1/search.cr)：搜索元数据与视频转录分开。我们的搜索不运行语音识别或翻译，不需要用户配置搜索 API Key。
- [Invidious / Transcript](https://github.com/iv-org/invidious/blob/master/src/invidious/videos/transcript.cr)：原生 transcript 的起止时间与字幕下载是两条不同链路，不能把 timedtext 空响应当作不存在字幕。实际测试发现当前视频的 `get_transcript` HTTP 请求也可能返回 400，因此保留轻量请求，并以原站转录面板作为云端浏览器兜底。
- [yt-dlp PO Token Guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide)：Cloudflare IP 的播放器请求可能被拦截，WEB timedtext 也可能 200 空响应。有字幕轨道不等于成功拿到了字幕。

## 最终流程

YouTube 页内搜索关键词 → 显示视频/频道/时长 → 点击导入 → 获取已有字幕 → 本机保存英文时间轴 → 必要时用内置 Ling 补译中文。

直接链接继续支持，另加显式「读取剪贴板链接」，只在点击时读取。

获取字幕先试轻量接口，失败后由 Pages 的 BROWSER binding 打开原站转录面板。不下载整集音频，不把没有音频地址的 YouTube 项目发给 Whisper。浏览器并发/速率/每日时间有平台额度限制，失败时允许重试。

旧的空结果缓存键已更新，空字幕不缓存。旧导入记录可在播放页点击「重新获取视频字幕」，不必删掉重导。重新导入相同原文会保留已经生成的中文。

## 验证视频

https://youtu.be/-d1dvrj_fMk

云端真实测试得到 411 条字幕，覆盖 0–3262 秒；视频搜索中能按 Jay Shetty / Vishen Lakhiani 找到此视频。末尾元数据需剔除，不作为字幕保存。测试还覆盖 URL 开头的减号、分享参数、字幕解析、旧记录刷新和已有中文保留。

## 整集翻译收尾

正式轻量接口也已实际返回覆盖整集的 569 条英文字幕。长文稿在客户端按 48 句分组，最多 3 组并行，每组完成即保存中文并显示进度。失败时保留已经完成的分组，重试只处理缺失中文；分组结果也写入本机 AI 缓存。每个 HTTP 请求内部最多通常两批模型调用，减少长请求超时和边缘子请求额度风险。

整集中文验收：正式站 569/569 条中文全部生成，刷新后仍保存，播放页面没有 JavaScript 错误。测试中一次临时 502 在重试后恢复，因此客户端对网络错误和 5xx 自动重试一次；不重复提交已完成分组，不重试参数错误等硬失败。

## 直接音频播放（`/api/youtube/audio`）

为解决 YouTube IFrame 嵌入在移动端 PWA 自动播放受限、锁屏/切后台中断、禁止嵌入视频（Error 101/150/153）及网络卡顿问题，导入的 YouTube 节目默认切换为同源原生 `<audio>` 播放（`/api/youtube/audio?v=<videoId>&q=standard|high`），同时在播放页菜单和错误栏保留「切换为原视频播放」与 YouTube 跳转。

- **协议选型**：参考 `yt-dlp`、`NewPipeExtractor`、`Metrolist/innertubex` 与 `invidious-companion` 的最新实测结论，避开已受 ~1 MiB PO Token 截断的 `ANDROID`/`IOS` 客户端，优先使用带 `visitorData` 的 `VISIONOS`、`IOS_PRODUCER` 与 `ANDROID_KIDS` 客户端获取无加密、完整时长的 `audio/mp4`（AAC M4A，标准 `itag=139` 48 kbps / 高音质 `itag=140` 128 kbps）直链；自动过滤自动配音（auto-dubbed）与 DRC 音轨。
- **反截断与多区容灾**：所有解析结果写入边缘缓存前均执行 1.2 MiB 偏移处的 Range 探活；当本地 Pages 边缘节点遇到 `LOGIN_REQUIRED` 风控时，自动通过服务绑定 `ENGINE` 调用 `daily-listening-engine` 的 `/v1/internal/youtube-audio`，并发竞速 `wnam`/`weur`/`apac`/`enam` 四个区域的 Durable Object 节点。
- **iOS Safari 与离线兼容**：完整实现 `HEAD`、`Accept-Ranges: bytes`、`ETag`、`If-Range` itag 锁定、`206 Partial Content`（兼容 iOS `bytes=0-1` 探测与 2 MiB 分片上限）、`MediaSession` 锁屏控制及 Service Worker 离线分段缓存。

