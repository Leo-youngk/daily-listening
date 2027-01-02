/**
 * Cloudflare Pages Function: GET & HEAD /api/podcasts/audio-proxy?url=...
 * 同源 CORS-Safe + Range 206 流式音频代理：
 * - 校验上游 Content-Type 必须为合法音频/二进制媒体，阻断 text/html、image/svg+xml 等同源 XSS 载荷；
 * - 强制附带 X-Content-Type-Options: nosniff、Content-Security-Policy: sandbox、Cross-Origin-Resource-Policy: same-origin；
 * - 继承 SSRF 公共地址校验与逐跳重定向检查。
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { fetchPublicHttpUrl, getEdgeCache, overEdgeRateLimit } from '../../_lib/cf-ai'

const SAFE_AUDIO_MIME_PREFIXES = ['audio/']
const SAFE_AUDIO_EXACT_MIMES = new Set([
  'application/ogg',
  'application/mp4',
  'application/x-m4a',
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

function validPartialRange(value: string | null, requested: string | null, length: string | null) {
  const parsed = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(value ?? '')
  if (!parsed) return false
  const start = Number(parsed[1]), end = Number(parsed[2]), total = Number(parsed[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || (Number.isFinite(total) && end >= total)) return false
  if (length !== null && Number(length) !== end - start + 1) return false
  const single = /^bytes=(\d+)-(\d*)$/i.exec(requested ?? '')
  if (single && (start !== Number(single[1]) || (single[2] && end > Number(single[2])))) return false
  const suffix = /^bytes=-(\d+)$/i.exec(requested ?? '')
  return !suffix || !Number.isFinite(total) || (end === total - 1 && start === Math.max(0, total - Number(suffix[1])))
}

// Stop waiting for upstream headers, but never time out a healthy playing body.
async function fetchAudioHeaders(url: string, request: Request, headers: Headers, env: CfPagesContext['env'], isHead: boolean, fresh: boolean, cachedTarget?: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), attempt ? 12_000 : 8_000)
    try {
      const response = await fetchPublicHttpUrl(attempt === 0 && cachedTarget ? cachedTarget : url, {
        method: isHead ? 'HEAD' : 'GET',
        headers,
        signal: AbortSignal.any([request.signal, deadline.signal]),
        ...(fresh ? { cache: 'no-store' } : {}),
      }, env, 10)
      if (attempt === 0 && ([408, 500, 502, 503, 504].includes(response.status) || (cachedTarget && [400, 401, 403, 404, 410].includes(response.status))) && !response.headers.has('retry-after')) {
        await response.body?.cancel().catch(() => {})
        continue
      }
      return response
    } catch (error) {
      if (attempt === 1 || request.signal.aborted) throw error
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('Audio upstream unavailable')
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
    const headers = new Headers({ 'User-Agent': 'DailyListeningPodcastClient/2.0', 'Accept-Encoding': 'identity' })
    // HEAD describes the full representation. If-Range is only meaningful on a GET with Range.
    const range = !isHead ? request.headers.get('range') : null
    if (range) headers.set('Range', range)
    const ifRange = request.headers.get('if-range')
    if (range && ifRange) headers.set('If-Range', ifRange)
    const parsedRequest = new URL(request.url)
    const fresh = parsedRequest.searchParams.get('fresh') === '1'
    const cache = rawUrl.length <= 2048 ? getEdgeCache(context.env) : null
    const cacheKey = cache ? new Request(new URL('/__dtl_audio_target/v1/' + encodeURIComponent(rawUrl), parsedRequest.origin)) : null
    let cachedTarget: string | undefined
    if (cache && cacheKey && !fresh) {
      try {
        const stored = await cache.match(cacheKey)
        if (stored) cachedTarget = (await stored.json() as { url?: string }).url
      } catch { /* optional accelerator; publisher URL remains authoritative */ }
    }

    // Podcast analytics chains (podtrac → pdst → … → CDN) can take 6+ redirects; each hop is still checked.
    const upstream = await fetchAudioHeaders(rawUrl, request, headers, context.env, isHead, fresh, cachedTarget)

    const upstreamType = upstream.headers.get('content-type')
    if (upstream.ok && !isAllowedProxiedAudioMime(upstreamType)) {
      await upstream.body?.cancel().catch(() => {})
      return new Response('Upstream response is not a supported audio media type', {
        status: 415,
        headers: defensiveHeaders(new Headers({ 'Cache-Control': 'no-store' })),
      })
    }

    const outHeaders = defensiveHeaders()
    const rawContentRange = upstream.headers.get('content-range')
    const encoded = Boolean(upstream.headers.get('content-encoding') && upstream.headers.get('content-encoding') !== 'identity')
    if (upstream.status === 206 && (encoded || !validPartialRange(rawContentRange, range, upstream.headers.get('content-length')))) {
      await upstream.body?.cancel().catch(() => {})
      return new Response('Invalid upstream audio range', { status: 502, headers: defensiveHeaders(new Headers({ 'Cache-Control': 'no-store' })) })
    }
    if (upstream.ok) {
      // Validators and lengths only describe the upstream body on success. Copying them
      // onto the short error text below would break the response framing.
      for (const key of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const val = upstream.headers.get(key)
        if (val && !(encoded && ['content-length', 'content-range', 'accept-ranges'].includes(key))) outHeaders.set(key, val)
      }
      const cleanMime = upstreamType?.split(';')[0].trim().toLowerCase()
      outHeaders.set('Content-Type', cleanMime && isAllowedProxiedAudioMime(cleanMime) ? cleanMime : 'application/octet-stream')
      // Only advertise seekable byte ranges when the upstream actually proves them.
      if (upstream.status === 206 && !outHeaders.has('accept-ranges')) outHeaders.set('Accept-Ranges', 'bytes')
      if (range && !ifRange && upstream.status === 200) outHeaders.delete('Accept-Ranges')
      outHeaders.set('Cache-Control', fresh ? 'no-store' : 'public, max-age=86400')
      // Safari may make multiple tiny Range requests. Reuse a recently validated redirect
      // target rather than repeating the publisher's tracking chain on every read. An
      // expired target falls back to the original enclosure; every hop is still checked.
      if (cache && cacheKey && upstream.url && upstream.url !== rawUrl && !/private|no-store/i.test(upstream.headers.get('cache-control') ?? '')) {
        context.waitUntil(cache.put(cacheKey, new Response(JSON.stringify({ url: upstream.url }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' },
        })).catch(() => {}))
      }
    } else {
      await upstream.body?.cancel().catch(() => {})
      if (upstream.status === 416 && /^bytes \*\/\d+$/i.test(rawContentRange ?? '')) {
        outHeaders.set('Content-Range', rawContentRange!)
        outHeaders.set('Accept-Ranges', 'bytes')
      }
      const retryAfter = upstream.headers.get('retry-after')
      if (retryAfter) outHeaders.set('Retry-After', retryAfter)
      outHeaders.set('Content-Type', 'text/plain; charset=utf-8')
      outHeaders.set('Cache-Control', 'no-store')
    }

    return new Response(isHead || upstream.status === 204 || upstream.status === 205 || upstream.status === 304 ? null : (upstream.ok ? upstream.body : `Upstream audio error (${upstream.status})`), {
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
