/**
 * Cloudflare Pages Function: GET & HEAD /api/podcasts/audio-proxy?url=...
 * 同源 CORS-Safe + Range 206 流式音频代理（彻底解决外部播客音频跨域与进度拖动）
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { assertPublicHttpUrl } from '../../_lib/cf-ai'

async function proxyAudio(context: CfPagesContext, isHead: boolean): Promise<Response> {
  const { request } = context
  const rawUrl = (new URL(request.url).searchParams.get('url') ?? '').trim()
  if (!rawUrl) return new Response('Missing url', { status: 400 })

  try {
    const safeUrl = assertPublicHttpUrl(rawUrl)
    const headers = new Headers({ 'User-Agent': 'DailyListeningPodcastClient/1.0' })
    const range = request.headers.get('range')
    if (range) headers.set('Range', range)
    const ifRange = request.headers.get('if-range')
    if (ifRange) headers.set('If-Range', ifRange)

    const upstream = await fetch(safeUrl.toString(), {
      method: isHead ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow',
    })

    const outHeaders = new Headers()
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const val = upstream.headers.get(key)
      if (val) outHeaders.set(key, val)
    }
    if (!outHeaders.has('accept-ranges')) outHeaders.set('Accept-Ranges', 'bytes')
    outHeaders.set('Cache-Control', 'public, max-age=86400')

    return new Response(isHead ? null : upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    })
  } catch (err) {
    return new Response(err instanceof Error ? err.message : 'Audio proxy failed', { status: 502 })
  }
}

export const onRequestGet = (context: CfPagesContext) => proxyAudio(context, false)
export const onRequestHead = (context: CfPagesContext) => proxyAudio(context, true)
