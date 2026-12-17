/**
 * Cloudflare Pages Function: GET & HEAD /api/podcasts/audio-proxy?url=...
 * 同源 CORS-Safe + Range 206 流式音频代理：
 * - 校验上游 Content-Type 必须为合法音频/二进制媒体，阻断 text/html、image/svg+xml 等同源 XSS 载荷；
 * - 强制附带 X-Content-Type-Options: nosniff、Content-Security-Policy: sandbox、Cross-Origin-Resource-Policy: same-origin；
 * - 继承 SSRF 公共地址校验与逐跳重定向检查。
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { fetchPublicHttpUrl, overEdgeRateLimit } from '../../_lib/cf-ai'

const SAFE_AUDIO_MIME_PREFIXES = ['audio/']
const SAFE_AUDIO_EXACT_MIMES = new Set([
  'application/ogg',
  'video/mp4',
  'video/mpeg',
  'application/octet-stream',
  'binary/octet-stream',
])

const BLOCKED_ACTIVE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/xml',
  'application/xml',
])

export function isAllowedProxiedAudioMime(rawHeader: string | null): boolean {
  if (!rawHeader) return true
  const mime = rawHeader.split(';')[0].trim().toLowerCase()
  if (!mime) return true
  if (BLOCKED_ACTIVE_MIMES.has(mime)) return false
  if (SAFE_AUDIO_MIME_PREFIXES.some(prefix => mime.startsWith(prefix))) return true
  return SAFE_AUDIO_EXACT_MIMES.has(mime)
}

function defensiveHeaders(base?: Headers): Headers {
  const headers = base ?? new Headers()
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Content-Security-Policy', 'sandbox')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  headers.set('X-Frame-Options', 'DENY')
  return headers
}

async function proxyAudio(context: CfPagesContext, isHead: boolean): Promise<Response> {
  const { request } = context
  const rawUrl = (new URL(request.url).searchParams.get('url') ?? '').trim()
  if (!rawUrl) {
    return new Response('Missing url', { status: 400, headers: defensiveHeaders() })
  }

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'audio-proxy', 120, 60)) {
    const headers = defensiveHeaders()
    headers.set('Retry-After', '10')
    return new Response('Too many audio requests', { status: 429, headers })
  }

  try {
    const headers = new Headers({ 'User-Agent': 'DailyListeningPodcastClient/1.0' })
    const range = request.headers.get('range')
    if (range) headers.set('Range', range)
    const ifRange = request.headers.get('if-range')
    if (ifRange) headers.set('If-Range', ifRange)

    // Podcast analytics chains (podtrac → pdst → … → CDN) can take 6+ redirects; each hop is still checked.
    const upstream = await fetchPublicHttpUrl(rawUrl, {
      method: isHead ? 'HEAD' : 'GET',
      headers,
      signal: request.signal,
    }, context.env, 10)

    const upstreamType = upstream.headers.get('content-type')
    if (upstream.ok && !isAllowedProxiedAudioMime(upstreamType)) {
      await upstream.body?.cancel().catch(() => {})
      return new Response('Upstream response is not a supported audio media type', {
        status: 415,
        headers: defensiveHeaders(new Headers({ 'Cache-Control': 'no-store' })),
      })
    }

    const outHeaders = defensiveHeaders()
    if (upstream.ok) {
      // Validators and lengths only describe the upstream body on success. Copying them
      // onto the short error text below would break the response framing.
      for (const key of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const val = upstream.headers.get(key)
        if (val) outHeaders.set(key, val)
      }
      const cleanMime = upstreamType?.split(';')[0].trim().toLowerCase()
      outHeaders.set('Content-Type', cleanMime && isAllowedProxiedAudioMime(cleanMime) ? cleanMime : 'application/octet-stream')
      if (!outHeaders.has('accept-ranges')) outHeaders.set('Accept-Ranges', 'bytes')
      outHeaders.set('Cache-Control', 'public, max-age=86400')
    } else {
      outHeaders.set('Content-Type', 'text/plain; charset=utf-8')
      outHeaders.set('Cache-Control', 'no-store')
    }

    return new Response(isHead ? null : (upstream.ok ? upstream.body : `Upstream audio error (${upstream.status})`), {
      status: upstream.status,
      headers: outHeaders,
    })
  } catch (err) {
    return new Response(err instanceof Error ? err.message : 'Audio proxy failed', {
      status: 502,
      headers: defensiveHeaders(new Headers({ 'Cache-Control': 'no-store' })),
    })
  }
}

export const onRequestGet = (context: CfPagesContext) => proxyAudio(context, false)
export const onRequestHead = (context: CfPagesContext) => proxyAudio(context, true)
