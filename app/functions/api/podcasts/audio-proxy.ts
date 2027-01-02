/**
 * Cloudflare Pages Function: GET & HEAD /api/podcasts/audio-proxy?url=...
 * 同源 CORS-Safe + Range 206 流式音频代理：
 * - 校验上游 Content-Type 必须为合法音频/二进制媒体，阻断 text/html、image/svg+xml 等同源 XSS 载荷；
 * - 强制附带 X-Content-Type-Options: nosniff、Content-Security-Policy: sandbox、Cross-Origin-Resource-Policy: same-origin；
 * - 继承 SSRF 公共地址校验与逐跳重定向检查。
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { assertPublicHttpUrl, fetchPublicHttpUrl, getEdgeCache, overEdgeRateLimit } from '../../_lib/cf-ai'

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

const MAX_PROBE_BYTES = 64 * 1024
const PROBE_CACHE_SECONDS = 60

// Only cache explicit, bounded ranges already requested by the media element.
// Never fetch a whole episode just to populate the cache.
function probeBytes(range: string | null): number {
  const match = /^bytes=(\d+)-(\d+)$/i.exec(range ?? '')
  if (!match) return 0
  const start = Number(match[1]), end = Number(match[2]), size = end - start + 1
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && size > 0 && size <= MAX_PROBE_BYTES ? size : 0
}

function publicCacheLifetime(headers: Headers, limit: number): number {
  const control = headers.get('cache-control') ?? ''
  if (/\b(?:private|no-store|no-cache)\b/i.test(control) || headers.has('set-cookie')) return 0
  const vary = headers.get('vary')
  if (vary && vary.split(',').some(v => !['accept-encoding', 'user-agent'].includes(v.trim().toLowerCase()))) return 0
  const age = /(?:^|,)\s*s-maxage\s*=\s*(\d+)/i.exec(control) ?? /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(control)
  return age ? Math.max(0, Math.min(limit, Number(age[1]) - (Number(headers.get('age')) || 0))) : limit
}

async function saveProbe(
  cache: NonNullable<ReturnType<typeof getEdgeCache>>, key: Request, source: Response,
  headers: Headers, expectedBytes: number, ttl: number,
) {
  if (!source.body) return
  const reader = source.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > expectedBytes) { void reader.cancel().catch(() => {}); return }
      chunks.push(part.value)
    }
    if (size !== expectedBytes) return
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    // Cache API rejects 206 responses; store an internal 200 carrying the exact
    // requested bytes and restore 206 only after validating the saved range.
    const cachedHeaders = new Headers(headers)
    cachedHeaders.set('X-DTL-Probe-Range', headers.get('content-range')!)
    cachedHeaders.delete('Content-Range')
    cachedHeaders.set('Cache-Control', 'max-age=' + ttl)
    await cache.put(key, new Response(bytes, { headers: cachedHeaders }))
  } finally { reader.releaseLock() }
}

async function cachedProbe(cache: NonNullable<ReturnType<typeof getEdgeCache>>, key: Request, range: string): Promise<Response | null> {
  const stored = await cache.match(key)
  if (!stored || stored.status !== 200) return null
  const headers = defensiveHeaders(new Headers(stored.headers))
  const contentRange = headers.get('x-dtl-probe-range')
  const length = headers.get('content-length')
  if (!contentRange || !length || Number(length) > probeBytes(range)
    || !validPartialRange(contentRange, range, length) || !isAllowedProxiedAudioMime(headers.get('content-type'))) {
    await stored.body?.cancel().catch(() => {}); return null
  }
  headers.delete('X-DTL-Probe-Range')
  headers.set('Content-Range', contentRange)
  headers.set('Server-Timing', 'podcast-probe;desc="edge-hit"')
  return new Response(stored.body, { status: 206, headers })
}

// Stop waiting for upstream headers, but never time out a healthy playing body.
async function fetchAudioHeaders(url: string, request: Request, headers: Headers, env: CfPagesContext['env'], isHead: boolean, fresh: boolean, cachedTarget?: string) {
  let nextTarget = cachedTarget || url
  for (let attempt = 0; attempt < 2; attempt++) {
    const target = nextTarget
    let lastHop = target
    const deadline = new AbortController()
    // A cold tracking chain can legitimately take 8–10 s. Give it a little
    // more time, then retry the already-validated final hop rather than the chain.
    const timer = setTimeout(() => deadline.abort(), attempt ? 7_000 : cachedTarget ? 8_000 : 11_000)
    try {
      const response = await fetchPublicHttpUrl(target, {
        method: isHead ? 'HEAD' : 'GET',
        headers,
        signal: AbortSignal.any([request.signal, deadline.signal]),
        ...(fresh ? { cache: 'no-store' } : {}),
      }, env, 10, hop => { lastHop = hop })
      if (attempt === 0 && ([408, 500, 502, 503, 504].includes(response.status) || (cachedTarget && [400, 401, 403, 404, 410].includes(response.status))) && !response.headers.has('retry-after')) {
        await response.body?.cancel().catch(() => {})
        // A cached signed URL may have expired. For other transient origin
        // failures continue at the validated hop to avoid duplicate tracking.
        nextTarget = cachedTarget ? url : lastHop
        continue
      }
      return response
    } catch (error) {
      if (attempt === 1 || request.signal.aborted) throw error
      nextTarget = cachedTarget ? url : lastHop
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
    assertPublicHttpUrl(rawUrl)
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
    const maxProbe = !isHead && !ifRange ? probeBytes(range) : 0
    const probeKey = cache && maxProbe && !fresh && !request.headers.has('authorization')
      ? new Request(new URL('/__dtl_audio_probe/v1/' + encodeURIComponent(rawUrl) + '/' + encodeURIComponent(range!), parsedRequest.origin))
      : null
    if (cache && probeKey) {
      try {
        const hit = await cachedProbe(cache, probeKey, range!)
        if (hit) return hit
      } catch { /* cache is optional */ }
    }
    let cachedTarget: string | undefined
    if (cache && cacheKey && !fresh) {
      try {
        const stored = await cache.match(cacheKey)
        if (stored) cachedTarget = (await stored.json() as { url?: string }).url
      } catch { /* optional accelerator; publisher URL remains authoritative */ }
    }

    // Podcast analytics chains (podtrac → pdst → … → CDN) can take 6+ redirects; each hop is still checked.
    const startedAt = performance.now()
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
    outHeaders.set('Server-Timing', 'podcast-upstream;dur=' + Math.round(performance.now() - startedAt) + ';desc="' + (cachedTarget ? 'resolved-target' : 'publisher') + '"')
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
      const downstreamTtl = publicCacheLifetime(upstream.headers, 86400)
      outHeaders.set('Cache-Control', fresh || downstreamTtl <= 0 ? 'no-store' : 'public, max-age=' + downstreamTtl)
      // Safari may make multiple tiny Range requests. Reuse a recently validated redirect
      // target rather than repeating the publisher's tracking chain on every read. An
      // expired target falls back to the original enclosure; every hop is still checked.
      const cacheTtl = publicCacheLifetime(upstream.headers, PROBE_CACHE_SECONDS)
      if (cache && cacheKey && upstream.url && upstream.url !== rawUrl && cacheTtl > 0) {
        context.waitUntil(cache.put(cacheKey, new Response(JSON.stringify({ url: upstream.url }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + cacheTtl },
        })).catch(() => {}))
      }
      const probeLength = Number(upstream.headers.get('content-length'))
      if (cache && probeKey && upstream.status === 206 && cacheTtl > 0
        && Number.isSafeInteger(probeLength) && probeLength > 0 && probeLength <= maxProbe && !encoded) {
        context.waitUntil(saveProbe(cache, probeKey, upstream.clone(), outHeaders, probeLength, cacheTtl).catch(() => {}))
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
