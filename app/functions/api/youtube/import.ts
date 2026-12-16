/**
 * Cloudflare Pages Function: GET /api/youtube/import?url=...
 * 解析 YouTube 视频链接，提取标题、频道、封面、时长与原生英中双语字幕（30 分钟边缘缓存）
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { getEdgeCache, jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'
import { fetchBrowserYoutubeEpisode } from '../../_lib/youtube-browser'
import { extractYoutubeVideoId, fetchYoutubeEpisode, preferYoutubeCaptions, withYoutubeCaptionCoverage } from '../../_lib/youtube'

export const onRequestGet = async (context: CfPagesContext): Promise<Response> => {
  const reqUrl = new URL(context.request.url)
  const rawUrl = (reqUrl.searchParams.get('url') ?? '').trim()
  const videoId = extractYoutubeVideoId(rawUrl)
  if (!videoId) {
    return jsonResp({ error: '请输入有效的 YouTube 视频链接（支持 youtube.com/watch、youtu.be、shorts）' }, 400)
  }

  const repair = reqUrl.searchParams.get('repair') === '1'
  const cache = getEdgeCache(context.env)
  const cacheKey = new Request(`${reqUrl.origin}/__cf_yt_import/v6/${videoId}`)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) return hit
  }

  // Cache misses trigger upstream InnerTube/BROWSER work; keep that path bounded per IP.
  const ip = context.request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'youtube-import', 20, 60)) {
    return new Response(JSON.stringify({ error: '导入请求过于频繁，请稍后重试', code: 'rate_limited' }), {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '10',
      },
    })
  }

  try {
    let payload = await fetchYoutubeEpisode(videoId, context.request.signal, repair)
    if ((!payload.hasCaptions || (repair && payload.transcriptPartial)) && context.env.BROWSER && !context.request.signal.aborted && payload.captionIssue !== 'no_english') {
      try {
        const browserPayload = await fetchBrowserYoutubeEpisode(videoId, context.env.BROWSER, payload.duration)
        const candidate = withYoutubeCaptionCoverage({
          ...browserPayload, author: browserPayload.author || payload.author, duration: browserPayload.duration || payload.duration,
        }, true)
        payload = preferYoutubeCaptions(payload, candidate)
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (!payload.hasCaptions) payload.captionIssue = message.includes('繁忙') ? 'busy' : message.includes('未完整加载') ? 'partial'
          : message.includes('未找到英文') ? 'no_english' : 'unavailable'
      }
    }
    const cacheable = payload.captionCoverage?.state === 'complete' && !payload.transcriptPartial
    const resp = jsonResp(payload, 200, cacheable ? 1800 : 0)
    if (cache && cacheable) context.waitUntil(cache.put(cacheKey, resp.clone()))
    return resp
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : '解析 YouTube 视频失败' }, 502)
  }
}
