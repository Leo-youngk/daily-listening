import type { CfPagesContext } from '../../_lib/cf-ai'
import { getEdgeCache, jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'
import { searchYoutubeVideos, YoutubeSearchError } from '../../_lib/youtube-search'

export const onRequestGet = async (context: CfPagesContext): Promise<Response> => {
  const reqUrl = new URL(context.request.url)
  const q = reqUrl.searchParams.get('q')?.trim().slice(0, 160) ?? ''
  if (!q) return jsonResp({ results: [], code: 'no_results' }, 200, 0)

  const cache = getEdgeCache(context.env)
  const key = new Request(`${reqUrl.origin}/__cf_youtube_search/v2/${encodeURIComponent(q.toLowerCase())}`)
  const hit = await cache?.match(key)
  if (hit) return hit

  const ip = context.request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'youtube-search', 30, 60)) {
    return new Response(JSON.stringify({ error: '搜索过于频繁，请稍后重试', code: 'rate_limited' }), {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '10',
      },
    })
  }

  try {
    const results = await searchYoutubeVideos(q, { signal: context.request.signal })
    if (!results.length) {
      // Never cache empty search results; upstream degradation can temporarily yield 0 rows.
      return jsonResp({ results: [], code: 'no_results' }, 200, 0)
    }
    const response = jsonResp({ results }, 200, 600)
    if (cache) context.waitUntil(cache.put(key, response.clone()))
    return response
  } catch (error) {
    if (error instanceof YoutubeSearchError) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      }
      if (error.retryAfterSec) headers['Retry-After'] = String(error.retryAfterSec)
      return new Response(JSON.stringify({ error: error.message, code: error.code }), {
        status: error.status,
        headers,
      })
    }
    return jsonResp({ error: 'YouTube 搜索暂不可用，请稍后重试', code: 'network_error' }, 502, 0)
  }
}
