/**
 * Cloudflare Pages Function: GET /api/podcasts/search?q=...
 * 站内播客直搜（Apple iTunes Podcasts 全球目录 + Cloudflare 边缘缓存 30 分钟）
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { getEdgeCache, jsonResp } from '../../_lib/cf-ai'

interface ItunesResult {
  collectionId?: number
  collectionName?: string
  artistName?: string
  artworkUrl600?: string
  artworkUrl100?: string
  feedUrl?: string
  primaryGenreName?: string
  trackCount?: number
  collectionViewUrl?: string
}

export const onRequestGet = async (context: CfPagesContext): Promise<Response> => {
  const url = new URL(context.request.url)
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100)
  if (!q) return jsonResp({ results: [] })

  const cache = getEdgeCache()
  const cacheKey = new Request(`${url.origin}/__cf_pod_search/v1/${encodeURIComponent(q.toLowerCase())}`)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) return hit
  }

  try {
    const apiUrl = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=20&term=${encodeURIComponent(q)}`
    const upstream = await fetch(apiUrl, {
      headers: { 'User-Agent': 'DailyListeningPodcastClient/1.0' },
    })
    if (!upstream.ok) return jsonResp({ error: `播客目录请求失败 (${upstream.status})` }, 502)

    const data = await upstream.json() as { results?: ItunesResult[] }
    const results = (data.results ?? [])
      .filter(item => item.feedUrl || item.collectionViewUrl)
      .map(item => ({
        id: String(item.collectionId ?? item.feedUrl ?? item.collectionName),
        title: item.collectionName ?? 'Untitled Podcast',
        author: item.artistName ?? '',
        artwork: item.artworkUrl600 ?? item.artworkUrl100 ?? '',
        feedUrl: item.feedUrl ?? '',
        genre: item.primaryGenreName ?? '',
        episodeCount: item.trackCount ?? 0,
        sourceUrl: item.collectionViewUrl ?? item.feedUrl ?? '',
      }))

    const resp = jsonResp({ results }, 200, 1800)
    if (cache) context.waitUntil(cache.put(cacheKey, resp.clone()))
    return resp
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : '搜索播客失败' }, 502)
  }
}
