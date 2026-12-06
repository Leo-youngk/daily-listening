import type { CfPagesContext } from '../../_lib/cf-ai'
import { getEdgeCache, jsonResp } from '../../_lib/cf-ai'
import { searchPodcastDirectory } from '../../../src/lib/podcast-directory'
import type { PodcastSearchResult } from '../../../src/lib/podcast-directory'

export const onRequestGet = async (context: CfPagesContext): Promise<Response> => {
  const url = new URL(context.request.url)
  const query = (url.searchParams.get('q') ?? '').trim().slice(0, 100)
  if (!query) return jsonResp({ results: [] })

  const cache = getEdgeCache(context.env)
  const cacheKey = new Request(`${url.origin}/__cf_pod_search/v2/${encodeURIComponent(query.toLowerCase())}`)
  let cached: { results: PodcastSearchResult[]; savedAt: number } | undefined
  try {
    cached = await (await cache?.match(cacheKey))?.json()
  } catch { /* Search remains available when the cache cannot be read. */ }
  if (cached && Date.now() - cached.savedAt < 30 * 60_000) return jsonResp({ results: cached.results })

  try {
    const results = await searchPodcastDirectory(query, context.request.signal)
    if (cache && results.length) {
      context.waitUntil(cache.put(cacheKey, jsonResp({ results, savedAt: Date.now() }, 200, 86400)))
    }
    return jsonResp({ results })
  } catch {
    if (cached?.results.length) return jsonResp({ results: cached.results })
    // The browser can use Apple's CORS-enabled API from the user's own connection.
    return jsonResp({ error: '播客目录暂时不可用，请稍后重试' }, 502)
  }
}
