/**
 * Cloudflare Pages Function: GET & HEAD /api/youtube/audio?v=<videoId>&q=<standard|high>
 * Same-origin Range-206 YouTube audio streaming endpoint:
 * - Resolves full-length unciphered M4A/AAC streams (VISIONOS / IOS_PRODUCER / ANDROID_KIDS)
 * - Falls back to multi-region Cloudflare Engine Durable Objects when the local edge IP is bot-checked
 * - Caches verified stream metadata at the edge and transparently re-resolves the pinned itag on 403/410
 * - Full HTTP 206 Partial Content + HEAD + ETag support for iOS Safari / PWA & offline chunk downloads
 */
import type { CfEnv, CfPagesContext } from '../../_lib/cf-ai.ts'
import { getEdgeCache, overEdgeRateLimit } from '../../_lib/cf-ai.ts'
import { extractYoutubeVideoId } from '../../_lib/youtube.ts'
import {
  cleanMediaMimeType,
  fetchYoutubeMediaRange,
  isCrossRegionSafeProfile,
  isValidResolvedYoutubeAudio,
  parseByteRange,
  probeYoutubeAudioUrl,
  resolveYoutubeAudioLocal,
} from '../../_lib/youtube-audio.ts'
import type { ResolvedYoutubeAudio, YoutubeAudioQuality } from '../../_lib/youtube-audio.ts'

const META_CACHE_TTL_SEC = 5400 // 90 min (YouTube signed URLs expire after ~6 hours)

function defensiveHeaders(base?: Headers): Headers {
  const headers = base ?? new Headers()
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Content-Security-Policy', 'sandbox')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  headers.set('X-Frame-Options', 'DENY')
  return headers
}

function errorResp(message: string, status: number, extra?: Record<string, string>): Response {
  const headers = defensiveHeaders(new Headers({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra,
  }))
  return new Response(message, { status, headers })
}

function metaCacheKey(origin: string, videoId: string, quality: YoutubeAudioQuality): Request {
  return new Request(`${origin}/__cf_yt_audio_meta/v1/${videoId}/${quality}`)
}

async function readCachedMeta(
  cache: Pick<Cache, 'match' | 'put'> | null,
  key: Request,
  videoId: string,
): Promise<ResolvedYoutubeAudio | null> {
  if (!cache) return null
  try {
    const hit = await cache.match(key)
    if (!hit) return null
    const parsed: unknown = await hit.json()
    return isValidResolvedYoutubeAudio(parsed, videoId) ? parsed : null
  } catch {
    return null
  }
}

async function writeCachedMeta(
  cache: Pick<Cache, 'match' | 'put'> | null,
  key: Request,
  resolved: ResolvedYoutubeAudio,
): Promise<void> {
  if (!cache) return
  try {
    const ttl = Math.max(60, Math.min(META_CACHE_TTL_SEC, Math.floor((resolved.expireAt - Date.now()) / 1000) - 600))
    await cache.put(key, new Response(JSON.stringify(resolved), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttl}`,
      },
    }))
  } catch { /* ignore cache write failure */ }
}

async function resolveViaEngine(
  env: CfEnv,
  videoId: string,
  quality: YoutubeAudioQuality,
  options: { pinnedItag?: number; continent?: string; exclude?: string[]; signal?: AbortSignal } = {},
): Promise<ResolvedYoutubeAudio | null> {
  if (!env.ENGINE) return null
  const excluded = [...(options.exclude ?? [])]
  for (let attempt = 0; attempt < 2; attempt++) {
    if (options.signal?.aborted) return null
    try {
      const params = new URLSearchParams({ v: videoId, q: quality })
      if (options.pinnedItag && options.pinnedItag > 0) params.set('itag', String(options.pinnedItag))
      if (options.continent) params.set('continent', options.continent)
      if (excluded.length) params.set('exclude', excluded.join(','))
      const res = await env.ENGINE.fetch(new Request(`https://engine/v1/internal/youtube-audio?${params}`))
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return null
      }
      const parsed: unknown = await res.json()
      if (!isValidResolvedYoutubeAudio(parsed, videoId)) return null
      // Verify the regional URL is actually reachable from this Pages edge colo before accepting/caching.
      const probe = await probeYoutubeAudioUrl(parsed.url, parsed.userAgent, parsed.contentLength, options.signal)
      if (probe.ok) {
        return { ...parsed, contentLength: probe.contentLength }
      }
      if (parsed.region && !excluded.includes(parsed.region)) {
        excluded.push(parsed.region)
      } else {
        return null
      }
    } catch {
      return null
    }
  }
  return null
}

async function resolveAudio(
  context: CfPagesContext,
  videoId: string,
  quality: YoutubeAudioQuality,
  options: { fresh?: boolean; pinnedItag?: number } = {},
): Promise<ResolvedYoutubeAudio | null> {
  const reqUrl = new URL(context.request.url)
  const cache = getEdgeCache(context.env)
  const key = metaCacheKey(reqUrl.origin, videoId, quality)

  if (!options.fresh) {
    const cached = await readCachedMeta(cache, key, videoId)
    if (cached && (!options.pinnedItag || cached.itag === options.pinnedItag)) {
      return cached
    }
  }

  let resolved = await resolveYoutubeAudioLocal(videoId, quality, {
    signal: context.request.signal,
    pinnedItag: options.pinnedItag,
    fastFailOnBotCheck: Boolean(context.env.ENGINE),
    crossRegionOnly: Boolean(context.env.ENGINE),
  })

  if (!resolved && context.env.ENGINE && !context.request.signal.aborted) {
    const continent = (context.request as Request & { cf?: { continent?: string } }).cf?.continent
    resolved = await resolveViaEngine(context.env, videoId, quality, {
      pinnedItag: options.pinnedItag,
      continent,
      signal: context.request.signal,
    })
  }

  if (resolved && isCrossRegionSafeProfile(resolved.profile)) {
    context.waitUntil(writeCachedMeta(cache, key, resolved))
  }
  return resolved
}

function buildAudioHeaders(resolved: ResolvedYoutubeAudio, length: number, contentRange?: string): Headers {
  const headers = defensiveHeaders(new Headers({
    'Content-Type': cleanMediaMimeType(resolved.mimeType),
    'Accept-Ranges': 'bytes',
    'Content-Length': String(length),
    'ETag': `"yt-${resolved.videoId}-${resolved.itag}-${resolved.contentLength}"`,
    'X-YouTube-Itag': String(resolved.itag),
    'X-YouTube-Profile': resolved.profile,
    'Cache-Control': 'public, max-age=3600',
  }))
  if (contentRange) headers.set('Content-Range', contentRange)
  return headers
}

async function handleYoutubeAudio(context: CfPagesContext, isHead: boolean): Promise<Response> {
  const { request } = context
  const reqUrl = new URL(request.url)
  const rawId = (reqUrl.searchParams.get('v') ?? reqUrl.searchParams.get('url') ?? '').trim()
  const videoId = extractYoutubeVideoId(rawId)
  if (!videoId) {
    return errorResp('Missing or invalid YouTube video id', 400)
  }

  const quality: YoutubeAudioQuality = reqUrl.searchParams.get('q') === 'high' ? 'high' : 'standard'
  const fresh = reqUrl.searchParams.get('fresh') === '1'

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'youtube-audio', 240, 60)) {
    return errorResp('Too many audio requests', 429, { 'Retry-After': '10' })
  }

  const ifRange = request.headers.get('if-range') ?? ''
  const ifRangeMatch = new RegExp(`^"yt-${videoId}-(\\d+)-\\d+"$`).exec(ifRange.trim())
  const requestedItag = ifRangeMatch ? Number(ifRangeMatch[1]) : undefined

  let resolved = await resolveAudio(context, videoId, quality, { fresh, pinnedItag: requestedItag })
  if (!resolved) {
    return errorResp('YouTube audio stream is temporarily unavailable', 502)
  }

  if (isHead) {
    return new Response(null, {
      status: 200,
      headers: buildAudioHeaders(resolved, resolved.contentLength),
    })
  }

  const rangeHeader = request.headers.get('range')
  const parsedRange = parseByteRange(rangeHeader, resolved.contentLength)
  if (parsedRange.kind === 'unsatisfiable') {
    return errorResp('Requested range not satisfiable', 416, {
      'Content-Range': `bytes */${resolved.contentLength}`,
    })
  }

  const upstreamRange = parsedRange.kind === 'range'
    ? `bytes=${parsedRange.start}-${parsedRange.end}`
    : null

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const upstream = await fetchYoutubeMediaRange(
        resolved.url,
        resolved.userAgent,
        upstreamRange,
        request.signal,
      )
      if (upstream.ok) {
        if (parsedRange.kind === 'range') {
          const expectedLen = parsedRange.end - parsedRange.start + 1
          const outLen = Number(upstream.headers.get('content-length')) || expectedLen
          const contentRange = upstream.headers.get('content-range')
            ?? `bytes ${parsedRange.start}-${parsedRange.end}/${resolved.contentLength}`
          return new Response(upstream.body, {
            status: 206,
            headers: buildAudioHeaders(resolved, outLen, contentRange),
          })
        }
        const outLen = Number(upstream.headers.get('content-length')) || resolved.contentLength
        return new Response(upstream.body, {
          status: 200,
          headers: buildAudioHeaders(resolved, outLen),
        })
      }

      const status = upstream.status
      await upstream.body?.cancel().catch(() => {})
      const retryable = status === 403 || status === 410 || status >= 500
      if (!retryable || attempt === 1 || request.signal.aborted) {
        return errorResp(`Upstream YouTube audio error (${status})`, status === 404 ? 404 : 502)
      }

      // Pin the same itag when retrying mid-file so byte offsets stay consistent.
      const pinnedItag = parsedRange.kind === 'range' && parsedRange.start > 0 ? resolved.itag : undefined
      const refreshed = await resolveAudio(context, videoId, quality, { fresh: true, pinnedItag })
      if (!refreshed) {
        return errorResp(`Upstream YouTube audio error (${status})`, 502)
      }
      resolved = refreshed
    } catch (err) {
      if (request.signal.aborted) return errorResp('Request aborted', 499)
      if (attempt === 1) {
        return errorResp(err instanceof Error ? err.message : 'YouTube audio proxy failed', 502)
      }
      const pinnedItag = parsedRange.kind === 'range' && parsedRange.start > 0 ? resolved.itag : undefined
      const refreshed = await resolveAudio(context, videoId, quality, { fresh: true, pinnedItag })
      if (!refreshed) return errorResp('YouTube audio stream is temporarily unavailable', 502)
      resolved = refreshed
    }
  }

  return errorResp('YouTube audio stream is temporarily unavailable', 502)
}

export const onRequestGet = (context: CfPagesContext) => handleYoutubeAudio(context, false)
export const onRequestHead = (context: CfPagesContext) => handleYoutubeAudio(context, true)
