/**
 * Cloudflare Pages Function: GET /api/youtube/import?url=...
 * 解析 YouTube 视频链接，提取标题、频道、封面、时长与原生英中双语字幕（30 分钟边缘缓存）
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { getEdgeCache, jsonResp } from '../../_lib/cf-ai'
import { extractYoutubeVideoId, fetchYoutubeEpisode } from '../../_lib/youtube'

export const onRequestGet = async (context: CfPagesContext): Promise<Response> => {
  const reqUrl = new URL(context.request.url)
  const rawUrl = (reqUrl.searchParams.get('url') ?? '').trim()
  const videoId = extractYoutubeVideoId(rawUrl)
  if (!videoId) {
    return jsonResp({ error: '请输入有效的 YouTube 视频链接（支持 youtube.com/watch、youtu.be、shorts）' }, 400)
  }

  const cache = getEdgeCache()
  const cacheKey = new Request(`${reqUrl.origin}/__cf_yt_import/v1/${videoId}`)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) return hit
  }

  try {
    const payload = await fetchYoutubeEpisode(videoId)
    const resp = jsonResp(payload, 200, 1800)
    if (cache) context.waitUntil(cache.put(cacheKey, resp.clone()))
    return resp
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : '解析 YouTube 视频失败' }, 502)
  }
}
