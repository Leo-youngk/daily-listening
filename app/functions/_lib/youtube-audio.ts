/**
 * Direct YouTube audio stream resolver & byte-range helpers (zero Node deps).
 *
 * Based on late-2026 InnerTube findings (yt-dlp, NewPipeExtractor, Metrolist/innertubex,
 * ReZenOnance, invidious-companion):
 * - ANDROID / ANDROID_VR / IOS now enforce GVS PO tokens past ~1 MiB (HTTP 403).
 * - VISIONOS (with visitorData) + IOS_PRODUCER + ANDROID_KIDS return unciphered,
 *   full-length direct audio/mp4 (AAC M4A, itag 139/140) streams without PO tokens
 *   or JS signature deciphering, natively playable by iOS Safari & PWA <audio>.
 * - Every resolved URL is probed past 1 MiB before acceptance so PO-capped or
 *   refused streams are never cached or served to the player.
 */
import { assertPublicHttpUrl } from './cf-ai.ts'

export type YoutubeAudioQuality = 'standard' | 'high'

export interface ResolvedYoutubeAudio {
  videoId: string
  url: string
  userAgent: string
  itag: number
  mimeType: string
  contentLength: number
  profile: string
  region?: string
  resolvedAt: number
  expireAt: number
}

interface AudioTrackInfo {
  id?: string
  displayName?: string
  audioIsDefault?: boolean
  isAutoDubbed?: boolean
}

export interface YoutubeStreamFormat {
  itag?: number
  url?: string
  mimeType?: string
  bitrate?: number
  contentLength?: string | number
  audioTrack?: AudioTrackInfo
}

export interface YoutubeStreamingDataShape {
  adaptiveFormats?: YoutubeStreamFormat[]
  formats?: YoutubeStreamFormat[]
}

interface PlayerApiResponse {
  playabilityStatus?: {
    status?: string
    reason?: string
  }
  videoDetails?: {
    videoId?: string
    isLiveContent?: boolean
    isLive?: boolean
  }
  streamingData?: YoutubeStreamingDataShape
}

export interface YoutubeAudioProfile {
  readonly name: string
  readonly endpoint: string
  readonly userAgent: string
  readonly clientId: string
  readonly clientVersion: string
  readonly needsVisitorData: boolean
  /** Whether resolved googlevideo.com URLs remain valid across Cloudflare egress IPs / regions. */
  readonly crossRegionSafe: boolean
  readonly client: Record<string, unknown>
}

export const YOUTUBE_AUDIO_PROFILES: readonly YoutubeAudioProfile[] = [
  {
    name: 'VISIONOS-1.04',
    endpoint: 'https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false',
    userAgent: 'com.google.visionos.youtube/1.04(RealityDevice17,1; U; CPU visionOS 26_6_0 like Mac OS X; US)',
    clientId: '101',
    clientVersion: '1.04',
    needsVisitorData: true,
    crossRegionSafe: true,
    client: {
      clientName: 'VISIONOS',
      clientVersion: '1.04',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.6.0.23O770',
      platform: 'MOBILE',
      clientScreen: 'WATCH',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'IOS_PRODUCER-0.147',
    endpoint: 'https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false',
    userAgent: 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    clientId: '92',
    clientVersion: '0.147.945',
    needsVisitorData: false,
    crossRegionSafe: true,
    client: {
      clientName: 'IOS_PRODUCER',
      clientVersion: '0.147.945',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'VISIONOS-0.1',
    endpoint: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
    clientId: '101',
    clientVersion: '0.1',
    needsVisitorData: true,
    crossRegionSafe: true,
    client: {
      clientName: 'VISIONOS',
      clientVersion: '0.1',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice14,1',
      osName: 'VISION_OS',
      osVersion: '1.3',
      platform: 'MOBILE',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'IOS_PRODUCER-0.10',
    endpoint: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    userAgent: 'com.google.ios.youtubeproducer/0.10 (iPhone16,2; U; CPU iOS 18_6_2 like Mac OS X;)',
    clientId: '92',
    clientVersion: '0.10',
    needsVisitorData: false,
    crossRegionSafe: true,
    client: {
      clientName: 'IOS_PRODUCER',
      clientVersion: '0.10',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.6.2.22G100',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'ANDROID_KIDS',
    endpoint: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    userAgent: 'com.google.android.apps.youtube.kids/7.36.1 (Linux; U; Android 11) gzip',
    clientId: '18',
    clientVersion: '7.36.1',
    needsVisitorData: false,
    crossRegionSafe: false,
    client: {
      clientName: 'ANDROID_KIDS',
      clientVersion: '7.36.1',
      osName: 'Android',
      osVersion: '11',
      androidSdkVersion: 30,
      hl: 'en',
      gl: 'US',
    },
  },
]

export function isCrossRegionSafeProfile(profileName: string): boolean {
  const hit = YOUTUBE_AUDIO_PROFILES.find(p => p.name === profileName)
  return hit ? hit.crossRegionSafe : true
}

export const DEFAULT_OPEN_RANGE_BYTES = 2 * 1024 * 1024 // 2 MiB per open-ended slice
export const MAX_RANGE_BYTES = 4 * 1024 * 1024 // 4 MiB ceiling per single proxied request
const PAST_ONE_MIB_PROBE_OFFSET = 1_200_000
const VISITOR_CACHE_TTL_MS = 10 * 60 * 1000
const CPN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

let cachedVisitorData: { value: string; expiresAt: number } | null = null

export function resetVisitorDataCache(): void {
  cachedVisitorData = null
}

function generateCpn(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < 16; i++) out += CPN_ALPHABET[bytes[i] & 63]
  return out
}

/** Restrict relayed media URLs strictly to HTTPS GoogleVideo CDN hosts. */
export function isAllowedYoutubeMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = assertPublicHttpUrl(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false
    return /^(?:[a-z0-9-]+\.)*googlevideo\.com$/i.test(parsed.hostname)
  } catch {
    return false
  }
}

function isDrcFormatUrl(url: string): boolean {
  return /(?:[?&]|%3D|;)drc(?:=|%3D)1\b/i.test(url) || url.includes('drc%3D1') || url.includes('drc=1')
}

export function cleanMediaMimeType(rawMime?: string): string {
  const base = (rawMime ?? '').split(';')[0].trim().toLowerCase()
  if (base === 'audio/mp4' || base === 'audio/webm' || base === 'audio/mpeg' || base === 'audio/ogg' || base === 'video/mp4') {
    return base
  }
  return 'audio/mp4'
}

function parseUrlContentLength(rawUrl: string, formatLength?: string | number): number {
  const fromField = Number(formatLength)
  if (Number.isSafeInteger(fromField) && fromField > 0) return fromField
  try {
    const clen = Number(new URL(rawUrl).searchParams.get('clen'))
    if (Number.isSafeInteger(clen) && clen > 0) return clen
  } catch { /* ignore */ }
  return 0
}

function parseUrlExpireMs(rawUrl: string, now: number): number {
  try {
    const exp = Number(new URL(rawUrl).searchParams.get('expire'))
    if (Number.isFinite(exp) && exp > now / 1000) return exp * 1000
  } catch { /* ignore */ }
  return now + 5 * 3600 * 1000
}

function preferOriginalTracks(formats: YoutubeStreamFormat[]): YoutubeStreamFormat[] {
  const defaults = formats.filter(f => !f.audioTrack || f.audioTrack.audioIsDefault === true)
  const nonDrcDefaults = defaults.filter(f => f.url && !isDrcFormatUrl(f.url))
  if (nonDrcDefaults.length) return nonDrcDefaults
  if (defaults.length) return defaults

  const nonDubbed = formats.filter(f => !f.audioTrack?.isAutoDubbed)
  if (nonDubbed.length) return nonDubbed

  const english = formats.filter(f => /^en(?:[-_.]|$)/i.test(f.audioTrack?.id ?? ''))
  if (english.length) return english
  return formats
}

/**
 * Pick the best iOS-Safari-compatible audio stream from InnerTube streamingData.
 * Always prefers original/default (non-auto-dubbed) non-DRC audio/mp4 (M4A/AAC):
 * - standard: itag 139 (48 kbps AAC) -> 140 (128 kbps AAC) -> other audio/mp4 -> itag 18
 * - high:     itag 140 (128 kbps AAC) -> highest audio/mp4 -> 139 -> itag 18
 * When pinnedItag is given, strictly returns that itag so mid-stream Range offsets never corrupt.
 */
export function selectYoutubeAudioFormat(
  streamingData: YoutubeStreamingDataShape | undefined,
  quality: YoutubeAudioQuality,
  pinnedItag?: number,
): YoutubeStreamFormat | null {
  if (!streamingData) return null
  const adaptive = (streamingData.adaptiveFormats ?? []).filter(f => f.url && isAllowedYoutubeMediaUrl(f.url))
  const progressive = (streamingData.formats ?? []).filter(f => f.url && isAllowedYoutubeMediaUrl(f.url))

  if (pinnedItag && pinnedItag > 0) {
    const exact = [...adaptive, ...progressive].filter(f => f.itag === pinnedItag)
    if (!exact.length) return null
    const preferred = preferOriginalTracks(exact)
    preferred.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
    return preferred[0] ?? null
  }

  const audioAdaptive = adaptive.filter(f => (f.mimeType ?? '').toLowerCase().startsWith('audio/'))
  const mp4Audio = audioAdaptive.filter(f => (f.mimeType ?? '').toLowerCase().includes('audio/mp4'))
  const candidatePool = mp4Audio.length ? preferOriginalTracks(mp4Audio) : preferOriginalTracks(audioAdaptive)

  if (candidatePool.length) {
    const preferredOrder = quality === 'high' ? [140, 139] : [139, 140]
    for (const itag of preferredOrder) {
      const hit = candidatePool.find(f => f.itag === itag)
      if (hit) return hit
    }
    const sorted = [...candidatePool].sort((a, b) =>
      quality === 'high' ? (b.bitrate ?? 0) - (a.bitrate ?? 0) : (a.bitrate ?? 0) - (b.bitrate ?? 0),
    )
    return sorted[0] ?? null
  }

  const mp4Progressive = progressive.filter(f => (f.mimeType ?? '').toLowerCase().includes('mp4'))
  const itag18 = mp4Progressive.find(f => f.itag === 18) ?? mp4Progressive[0] ?? progressive[0]
  return itag18 ?? null
}

export type ByteRangeParseResult =
  | { kind: 'none' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number }

/**
 * Parse an HTTP Range header against totalLength, capping open-ended `bytes=N-`
 * requests so Cloudflare Workers never buffer/throttle huge multi-tens-of-MB streams.
 */
export function parseByteRange(
  rangeHeader: string | null,
  totalLength: number,
  openChunkBytes = DEFAULT_OPEN_RANGE_BYTES,
  maxRangeBytes = MAX_RANGE_BYTES,
): ByteRangeParseResult {
  if (!rangeHeader || !rangeHeader.trim()) return { kind: 'none' }
  if (!Number.isSafeInteger(totalLength) || totalLength <= 0) return { kind: 'unsatisfiable' }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) return { kind: 'unsatisfiable' }
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return { kind: 'unsatisfiable' }

  let start: number
  let end: number
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    start = Math.max(0, totalLength - suffix)
    end = totalLength - 1
  } else {
    start = Number(rawStart)
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) return { kind: 'unsatisfiable' }
    if (!rawEnd) {
      end = Math.min(totalLength - 1, start + openChunkBytes - 1)
    } else {
      const requestedEnd = Number(rawEnd)
      if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return { kind: 'unsatisfiable' }
      end = Math.min(totalLength - 1, requestedEnd, start + maxRangeBytes - 1)
    }
  }
  return { kind: 'range', start, end }
}

/** Parse total length from a `Content-Range: bytes X-Y/TOTAL` header. */
export function totalLengthFromContentRange(header: string | null): number {
  if (!header) return 0
  const m = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header.trim())
  const total = m ? Number(m[1]) : 0
  return Number.isSafeInteger(total) && total > 0 ? total : 0
}

/**
 * Fetch a GoogleVideo URL while manually validating every redirect hop stays on
 * `*.googlevideo.com` over HTTPS (prevents SSRF / open-proxy escape).
 */
export async function fetchYoutubeMediaRange(
  rawUrl: string,
  userAgent: string,
  rangeHeader: string | null,
  signal?: AbortSignal,
  maxHops = 5,
): Promise<Response> {
  if (!isAllowedYoutubeMediaUrl(rawUrl)) {
    throw new Error('Blocked non-GoogleVideo media host')
  }
  let current = rawUrl
  for (let hop = 0; hop <= maxHops; hop++) {
    const headers = new Headers({ 'User-Agent': userAgent })
    if (rangeHeader) headers.set('Range', rangeHeader)
    const response = await fetch(current, { headers, redirect: 'manual', signal })
    const location = response.headers.get('location')
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response
    await response.body?.cancel().catch(() => {})
    if (hop === maxHops) throw new Error('Too many GoogleVideo redirects')
    const next = new URL(location, current).toString()
    if (!isAllowedYoutubeMediaUrl(next)) {
      throw new Error('Blocked redirect to non-GoogleVideo host')
    }
    current = next
  }
  throw new Error('Too many GoogleVideo redirects')
}

export async function mintYoutubeVisitorData(signal?: AbortSignal, forceRefresh = false): Promise<string> {
  const now = Date.now()
  if (!forceRefresh && cachedVisitorData && cachedVisitorData.expiresAt > now) {
    return cachedVisitorData.value
  }
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': YOUTUBE_AUDIO_PROFILES[0].userAgent,
        'X-Goog-Api-Format-Version': '2',
      },
      body: JSON.stringify({ context: { client: YOUTUBE_AUDIO_PROFILES[0].client } }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    })
    if (res.ok) {
      const data = await res.json() as { responseContext?: { visitorData?: string } }
      const value = data?.responseContext?.visitorData?.trim()
      if (value) {
        cachedVisitorData = { value, expiresAt: now + VISITOR_CACHE_TTL_MS }
        return value
      }
    } else {
      await res.body?.cancel().catch(() => {})
    }
  } catch { /* fall through to sw.js_data */ }

  try {
    const res = await fetch('https://www.youtube.com/sw.js_data', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    })
    if (res.ok) {
      const text = await res.text()
      const hit = /Cg[A-Za-z0-9_%-]{35,}/.exec(text)?.[0]
      if (hit) {
        cachedVisitorData = { value: hit, expiresAt: now + VISITOR_CACHE_TTL_MS }
        return hit
      }
    } else {
      await res.body?.cancel().catch(() => {})
    }
  } catch { /* ignore */ }
  return ''
}

/**
 * Probe the stream URL past the ~1 MiB PO-token cutoff so we never accept or cache
 * a preview-capped URL (such as ANDROID/IOS without a GVS PO token).
 */
export async function probeYoutubeAudioUrl(
  url: string,
  userAgent: string,
  reportedLength: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; contentLength: number; status: number }> {
  const probeStart = reportedLength > PAST_ONE_MIB_PROBE_OFFSET + 1 ? PAST_ONE_MIB_PROBE_OFFSET : 0
  const probeEnd = reportedLength > 0 ? Math.min(reportedLength - 1, probeStart + 1) : 1
  const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(6_000)]) : AbortSignal.timeout(6_000)
  const response = await fetchYoutubeMediaRange(url, userAgent, `bytes=${probeStart}-${probeEnd}`, probeSignal)
  const status = response.status
  const fromRange = totalLengthFromContentRange(response.headers.get('content-range'))
  const fromLen = status === 200 ? Number(response.headers.get('content-length')) || 0 : 0
  await response.body?.cancel().catch(() => {})
  if (status !== 200 && status !== 206) {
    return { ok: false, contentLength: 0, status }
  }
  const contentLength = fromRange || reportedLength || fromLen
  return { ok: contentLength > 0, contentLength, status }
}

export interface ResolveYoutubeAudioOptions {
  signal?: AbortSignal
  pinnedItag?: number
  /**
   * When a multi-region fallback (e.g. Cloudflare Engine Durable Objects) is available,
   * fail fast if the primary VISIONOS client gets LOGIN_REQUIRED on this Worker IP.
   */
  fastFailOnBotCheck?: boolean
  /** Exclude IP-bound clients (e.g. ANDROID_KIDS) whose URLs cannot be relayed across regions/egress IPs. */
  crossRegionOnly?: boolean
  profiles?: readonly YoutubeAudioProfile[]
  skipProbe?: boolean
}

export async function resolveYoutubeAudioLocal(
  videoId: string,
  quality: YoutubeAudioQuality = 'standard',
  options: ResolveYoutubeAudioOptions = {},
): Promise<ResolvedYoutubeAudio | null> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null
  const baseProfiles = options.profiles ?? YOUTUBE_AUDIO_PROFILES
  const profiles = options.crossRegionOnly ? baseProfiles.filter(p => p.crossRegionSafe) : baseProfiles
  const baseSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(14_000)])
    : AbortSignal.timeout(14_000)

  let visitorData = await mintYoutubeVisitorData(baseSignal)
  let refreshedVisitor = false

  for (const profile of profiles) {
    if (baseSignal.aborted) return null
    try {
      const clientPayload = profile.needsVisitorData && visitorData
        ? { ...profile.client, visitorData }
        : profile.client
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': profile.userAgent,
        'X-YouTube-Client-Name': profile.clientId,
        'X-YouTube-Client-Version': profile.clientVersion,
        'X-Goog-Api-Format-Version': '2',
      }
      if (profile.needsVisitorData && visitorData) {
        headers['X-Goog-Visitor-Id'] = visitorData
      }
      const res = await fetch(`${profile.endpoint}&id=${encodeURIComponent(videoId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          videoId,
          cpn: generateCpn(),
          contentCheckOk: true,
          racyCheckOk: true,
          context: { client: clientPayload },
        }),
        signal: AbortSignal.any([baseSignal, AbortSignal.timeout(7_000)]),
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        if (res.status === 400 && profile.needsVisitorData && !refreshedVisitor) {
          refreshedVisitor = true
          visitorData = await mintYoutubeVisitorData(baseSignal, true)
        }
        continue
      }
      const data = await res.json() as PlayerApiResponse
      if (data.videoDetails?.videoId && data.videoDetails.videoId !== videoId) continue
      if (data.videoDetails?.isLive) return null

      const status = data.playabilityStatus?.status ?? ''
      const format = selectYoutubeAudioFormat(data.streamingData, quality, options.pinnedItag)
      if (!format?.url) {
        if (status === 'LOGIN_REQUIRED') {
          resetVisitorDataCache()
          if (options.fastFailOnBotCheck && profile.name === 'IOS_PRODUCER-0.147') {
            return null
          }
          if (!refreshedVisitor) {
            refreshedVisitor = true
            visitorData = await mintYoutubeVisitorData(baseSignal, true)
          }
        }
        continue
      }

      const reportedLength = parseUrlContentLength(format.url, format.contentLength)
      let contentLength = reportedLength
      if (!options.skipProbe) {
        const probe = await probeYoutubeAudioUrl(format.url, profile.userAgent, reportedLength, baseSignal)
        if (!probe.ok) continue
        contentLength = probe.contentLength
      }
      if (contentLength <= 0) continue

      const now = Date.now()
      return {
        videoId,
        url: format.url,
        userAgent: profile.userAgent,
        itag: Number(format.itag) || 140,
        mimeType: cleanMediaMimeType(format.mimeType),
        contentLength,
        profile: profile.name,
        resolvedAt: now,
        expireAt: parseUrlExpireMs(format.url, now),
      }
    } catch {
      if (baseSignal.aborted) return null
    }
  }
  return null
}

export function isValidResolvedYoutubeAudio(value: unknown, videoId: string): value is ResolvedYoutubeAudio {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ResolvedYoutubeAudio>
  return item.videoId === videoId
    && typeof item.url === 'string' && isAllowedYoutubeMediaUrl(item.url)
    && typeof item.userAgent === 'string' && item.userAgent.length > 0
    && typeof item.itag === 'number' && Number.isSafeInteger(item.itag) && item.itag > 0
    && typeof item.mimeType === 'string' && item.mimeType.length > 0
    && typeof item.contentLength === 'number' && Number.isSafeInteger(item.contentLength) && item.contentLength > 0
    && typeof item.expireAt === 'number' && item.expireAt > Date.now() + 5 * 60 * 1000
}
