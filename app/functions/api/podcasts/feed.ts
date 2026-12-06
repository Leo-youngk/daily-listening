/**
 * Cloudflare Pages Function: GET /api/podcasts/feed?url=...
 * 播客源解析：支持 Apple Podcasts 分享链、RSS/Atom XML、直链音频，15 分钟边缘缓存
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { assertPublicHttpUrl, fetchPublicHttpUrl, getEdgeCache, jsonResp, parseRssOrAtomXml } from '../../_lib/cf-ai'

export const onRequestGet = async (context: CfPagesContext): Promise<Response> => {
  const reqUrl = new URL(context.request.url)
  const rawUrl = (reqUrl.searchParams.get('url') ?? '').trim()
  if (!rawUrl) return jsonResp({ error: '请提供有效的播客链接或 RSS 地址' }, 400)

  const cache = getEdgeCache(context.env)
  const cacheKey = new Request(`${reqUrl.origin}/__cf_pod_feed/v1/${encodeURIComponent(rawUrl)}`)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) return hit
  }

  try {
    let targetUrl = assertPublicHttpUrl(rawUrl).toString()

    // 1) Apple Podcasts 分享链接自动换取官方 RSS feedUrl
    const appleMatch = /podcasts\.apple\.com\/[^/]+\/podcast\/[^?#]*id(\d+)/i.exec(targetUrl)
    if (appleMatch) {
      const lookupRes = await fetch(`https://itunes.apple.com/lookup?id=${appleMatch[1]}&entity=podcast`, {
        headers: { 'User-Agent': 'DailyListeningPodcastClient/1.0' },
        signal: AbortSignal.any([context.request.signal, AbortSignal.timeout(6000)]),
      })
      if (lookupRes.ok) {
        const lookup = await lookupRes.json() as { results?: Array<{ feedUrl?: string }> }
        if (lookup.results?.[0]?.feedUrl) {
          targetUrl = assertPublicHttpUrl(lookup.results[0].feedUrl).toString()
        }
      }
    }

    // 2) 直接音频链接兜底
    if (/\.(mp3|m4a|aac|ogg|wav|opus)(\?|$)/i.test(targetUrl)) {
      const fileName = decodeURIComponent(new URL(targetUrl).pathname.split('/').pop() || 'Imported Audio')
        .replace(/\.[^.]+$/, '')
        .replace(/[_-]+/g, ' ')
      const direct = {
        show: {
          title: fileName,
          author: new URL(targetUrl).hostname,
          artwork: '',
          description: '通过音频直链导入',
          feedUrl: targetUrl,
        },
        episodes: [{
          id: targetUrl,
          title: fileName,
          date: new Date().toISOString().slice(0, 10),
          duration: 0,
          audioUrl: targetUrl,
          cover: '',
          description: '',
        }],
      }
      return jsonResp(direct, 200, 900)
    }

    const upstream = await fetchPublicHttpUrl(targetUrl, {
      headers: {
        'User-Agent': 'DailyListeningPodcastClient/1.0',
        Accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
      signal: AbortSignal.any([context.request.signal, AbortSignal.timeout(12000)]),
    }, context.env)
    if (!upstream.ok) return jsonResp({ error: `播客源返回 HTTP ${upstream.status}` }, 502)

    const contentType = upstream.headers.get('content-type') || ''
    if (contentType.startsWith('audio/')) {
      const fileName = decodeURIComponent(new URL(targetUrl).pathname.split('/').pop() || 'Imported Audio')
      return jsonResp({
        show: { title: fileName, author: new URL(targetUrl).hostname, artwork: '', description: '', feedUrl: targetUrl },
        episodes: [{
          id: targetUrl,
          title: fileName,
          date: new Date().toISOString().slice(0, 10),
          duration: 0,
          audioUrl: targetUrl,
          cover: '',
          description: '',
        }],
      }, 200, 900)
    }

    const text = await upstream.text()
    const parsed = parseRssOrAtomXml(text, targetUrl)
    if (!parsed) {
      return jsonResp({ error: '未能从该链接解析出可播放的播客单集，请确认这是有效的 RSS 地址' }, 422)
    }

    const resp = jsonResp(parsed, 200, 900)
    if (cache) context.waitUntil(cache.put(cacheKey, resp.clone()))
    return resp
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : '解析播客链接失败' }, 502)
  }
}
