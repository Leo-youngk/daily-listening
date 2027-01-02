// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_OPEN_RANGE_BYTES,
  MAX_RANGE_BYTES,
  fetchYoutubeMediaRange,
  isAllowedYoutubeMediaUrl,
  isCrossRegionSafeProfile,
  parseByteRange,
  resetVisitorDataCache,
  resolveYoutubeAudioLocal,
  selectYoutubeAudioFormat,
} from '../functions/_lib/youtube-audio'
import type { ResolvedYoutubeAudio, YoutubeStreamingDataShape } from '../functions/_lib/youtube-audio'
import { onRequestGet, onRequestHead } from '../functions/api/youtube/audio'

// Loaded by path at runtime: the engine's own types depend on the Workers runtime declarations.
const engineModule = '../engine/src/index.ts'
const dummyAssets = { fetch: async () => new Response(null, { status: 404 }) }

const VIDEO_ID = 'J7DzL2_Na80'
const FUTURE_EXPIRE = Math.floor(Date.now() / 1000) + 6 * 3600
const MEDIA_URL_139 = `https://rr1---sn-test.googlevideo.com/videoplayback?itag=139&clen=4800000&expire=${FUTURE_EXPIRE}`
const MEDIA_URL_140 = `https://rr2---sn-test.googlevideo.com/videoplayback?itag=140&clen=12800000&expire=${FUTURE_EXPIRE}`

function memoryCache() {
  const store = new Map<string, Response>()
  const keyOf = (input: RequestInfo | URL) => input instanceof Request ? input.url : String(input)
  return {
    store,
    cache: {
      match: vi.fn(async (input: RequestInfo | URL) => store.get(keyOf(input))?.clone()),
      put: vi.fn(async (input: RequestInfo | URL, response: Response) => { store.set(keyOf(input), response.clone()) }),
    },
  }
}

beforeEach(() => {
  resetVisitorDataCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetVisitorDataCache()
})

describe('selectYoutubeAudioFormat', () => {
  it('excludes auto-dubbed and DRC tracks and picks original M4A for standard vs high quality', () => {
    const streamingData: YoutubeStreamingDataShape = {
      adaptiveFormats: [
        {
          itag: 139,
          url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=139&lang=bn&expire=${FUTURE_EXPIRE}`,
          mimeType: 'audio/mp4; codecs="mp4a.40.5"',
          bitrate: 49_000,
          contentLength: '4700000',
          audioTrack: { id: 'bn.4', audioIsDefault: false, isAutoDubbed: true },
        },
        {
          itag: 139,
          url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=139&drc=1&expire=${FUTURE_EXPIRE}`,
          mimeType: 'audio/mp4; codecs="mp4a.40.5"',
          bitrate: 49_500,
          contentLength: '4800000',
          audioTrack: { id: 'en.4', audioIsDefault: true, isAutoDubbed: false },
        },
        {
          itag: 139,
          url: MEDIA_URL_139,
          mimeType: 'audio/mp4; codecs="mp4a.40.5"',
          bitrate: 48_800,
          contentLength: '4800000',
          audioTrack: { id: 'en.4', audioIsDefault: true, isAutoDubbed: false },
        },
        {
          itag: 140,
          url: MEDIA_URL_140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 129_000,
          contentLength: '12800000',
          audioTrack: { id: 'en.4', audioIsDefault: true, isAutoDubbed: false },
        },
        {
          itag: 251,
          url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=251&expire=${FUTURE_EXPIRE}`,
          mimeType: 'audio/webm; codecs="opus"',
          bitrate: 140_000,
          contentLength: '13000000',
        },
      ],
    }

    expect(selectYoutubeAudioFormat(streamingData, 'standard')?.url).toBe(MEDIA_URL_139)
    expect(selectYoutubeAudioFormat(streamingData, 'high')?.url).toBe(MEDIA_URL_140)
    expect(selectYoutubeAudioFormat(streamingData, 'standard', 140)?.url).toBe(MEDIA_URL_140)
    expect(selectYoutubeAudioFormat(streamingData, 'standard', 999)).toBeNull()
  })

  it('rejects non-googlevideo URLs and falls back to progressive itag 18 when no adaptive audio exists', () => {
    const itag18Url = `https://rr3---sn-test.googlevideo.com/videoplayback?itag=18&expire=${FUTURE_EXPIRE}`
    const streamingData: YoutubeStreamingDataShape = {
      adaptiveFormats: [
        { itag: 139, url: 'https://evil.example.com/audio.m4a', mimeType: 'audio/mp4', bitrate: 48_000 },
        { itag: 140, url: 'http://rr1---sn-test.googlevideo.com/videoplayback?itag=140', mimeType: 'audio/mp4', bitrate: 128_000 },
      ],
      formats: [
        { itag: 18, url: itag18Url, mimeType: 'video/mp4; codecs="avc1, mp4a.40.2"', bitrate: 500_000 },
      ],
    }
    expect(selectYoutubeAudioFormat(streamingData, 'standard')?.url).toBe(itag18Url)
  })
})

describe('parseByteRange & GoogleVideo host allowlist', () => {
  it('handles iOS 0-1 probes, open-ended 2 MiB caps, explicit 4 MiB ceilings, suffix ranges, and 416 errors', () => {
    expect(parseByteRange(null, 10_000_000)).toEqual({ kind: 'none' })
    expect(parseByteRange('bytes=0-1', 10_000_000)).toEqual({ kind: 'range', start: 0, end: 1 })
    expect(parseByteRange('bytes=0-', 10_000_000)).toEqual({ kind: 'range', start: 0, end: DEFAULT_OPEN_RANGE_BYTES - 1 })
    expect(parseByteRange('bytes=9500000-', 10_000_000)).toEqual({ kind: 'range', start: 9_500_000, end: 9_999_999 })
    expect(parseByteRange('bytes=0-9999999', 10_000_000)).toEqual({ kind: 'range', start: 0, end: MAX_RANGE_BYTES - 1 })
    expect(parseByteRange('bytes=-512', 10_000)).toEqual({ kind: 'range', start: 9488, end: 9999 })
    expect(parseByteRange('bytes=10000-', 10_000)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=50-10', 10_000)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=0-1,2-3', 10_000)).toEqual({ kind: 'unsatisfiable' })
  })

  it('strictly limits direct fetches and redirects to HTTPS *.googlevideo.com', async () => {
    expect(isAllowedYoutubeMediaUrl(MEDIA_URL_139)).toBe(true)
    expect(isAllowedYoutubeMediaUrl('http://rr1.googlevideo.com/videoplayback')).toBe(false)
    expect(isAllowedYoutubeMediaUrl('https://googlevideo.com.evil.test/videoplayback')).toBe(false)
    expect(isAllowedYoutubeMediaUrl('https://user:pass@rr1.googlevideo.com/videoplayback')).toBe(false)
    expect(isAllowedYoutubeMediaUrl('https://rr1.googlevideo.com:8443/videoplayback')).toBe(false)

    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://rr9---sn-next.googlevideo.com/videoplayback?itag=139' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 206 }))
    vi.stubGlobal('fetch', fetcher)
    const okRes = await fetchYoutubeMediaRange(MEDIA_URL_139, 'TestUA/1.0', 'bytes=0-1')
    expect(okRes.status).toBe(206)
    expect(fetcher).toHaveBeenCalledTimes(2)

    fetcher.mockReset()
    fetcher.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }))
    await expect(fetchYoutubeMediaRange(MEDIA_URL_139, 'TestUA/1.0', 'bytes=0-1')).rejects.toThrow('Blocked redirect')
  })
})

describe('resolveYoutubeAudioLocal', () => {
  it('mints visitorData, rejects PO-token-capped profiles on past-1MiB probe, and falls back to IOS_PRODUCER', async () => {
    const cappedUrl = `https://rr1---sn-cap.googlevideo.com/videoplayback?itag=139&clen=4800000&expire=${FUTURE_EXPIRE}`
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/youtubei/v1/visitor_id')) {
        return Response.json({ responseContext: { visitorData: 'CgtTestVisitorData1234567890abcdef' } })
      }
      if (url.includes('/youtubei/v1/player')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { context?: { client?: { clientName?: string; visitorData?: string } } }
        const clientName = body.context?.client?.clientName
        if (clientName === 'VISIONOS') {
          expect(body.context?.client?.visitorData).toBe('CgtTestVisitorData1234567890abcdef')
          return Response.json({
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: VIDEO_ID, isLive: false },
            streamingData: { adaptiveFormats: [{ itag: 139, url: cappedUrl, mimeType: 'audio/mp4', contentLength: '4800000' }] },
          })
        }
        if (clientName === 'IOS_PRODUCER') {
          return Response.json({
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: VIDEO_ID, isLive: false },
            streamingData: { adaptiveFormats: [{ itag: 139, url: MEDIA_URL_139, mimeType: 'audio/mp4', contentLength: '4800000' }] },
          })
        }
      }
      if (url === cappedUrl) {
        // Simulates YouTube cutting off non-PO stream past 1 MiB.
        const range = new Headers(init?.headers).get('range')
        expect(range).toBe('bytes=1200000-1200001')
        return new Response('Forbidden', { status: 403 })
      }
      if (url === MEDIA_URL_139) {
        return new Response('ab', { status: 206, headers: { 'Content-Range': 'bytes 1200000-1200001/4800000' } })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetcher)

    const resolved = await resolveYoutubeAudioLocal(VIDEO_ID, 'standard')
    expect(resolved).toMatchObject({
      videoId: VIDEO_ID,
      url: MEDIA_URL_139,
      itag: 139,
      mimeType: 'audio/mp4',
      contentLength: 4_800_000,
      profile: 'IOS_PRODUCER-0.147',
    })
  })

  it('fails fast on VISIONOS LOGIN_REQUIRED when fastFailOnBotCheck is enabled and rejects live streams', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/youtubei/v1/visitor_id')) return new Response('', { status: 500 })
      if (url.includes('/sw.js_data')) return new Response('["Cg1234567890abcdefghijklmnopqrstuvwxyz12345"]')
      if (url.includes('/youtubei/v1/player')) {
        return Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you are not a bot' } })
      }
      return new Response('', { status: 404 })
    })
    vi.stubGlobal('fetch', fetcher)

    const botChecked = await resolveYoutubeAudioLocal(VIDEO_ID, 'standard', { fastFailOnBotCheck: true })
    expect(botChecked).toBeNull()
    expect(fetcher.mock.calls.filter(([u]) => String(u).includes('/youtubei/v1/player'))).toHaveLength(2)

    fetcher.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/youtubei/v1/visitor_id')) return Response.json({ responseContext: { visitorData: 'CgtLiveTestVisitorData' } })
      return Response.json({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: VIDEO_ID, isLive: true } })
    })
    expect(await resolveYoutubeAudioLocal(VIDEO_ID, 'standard')).toBeNull()
  })

  it('excludes IP-bound ANDROID_KIDS when crossRegionOnly is enabled', async () => {
    expect(isCrossRegionSafeProfile('VISIONOS-1.04')).toBe(true)
    expect(isCrossRegionSafeProfile('IOS_PRODUCER-0.147')).toBe(true)
    expect(isCrossRegionSafeProfile('ANDROID_KIDS')).toBe(false)

    const clientsCalled: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/youtubei/v1/visitor_id')) return Response.json({ responseContext: { visitorData: 'CgtCrossRegionTest' } })
      const body = JSON.parse(String(init?.body ?? '{}')) as { context?: { client?: { clientName?: string } } }
      clientsCalled.push(body.context?.client?.clientName ?? '')
      return Response.json({ playabilityStatus: { status: 'UNPLAYABLE' } })
    }))

    expect(await resolveYoutubeAudioLocal(VIDEO_ID, 'standard', { crossRegionOnly: true })).toBeNull()
    expect(clientsCalled).not.toContain('ANDROID_KIDS')
    expect(clientsCalled).toContain('IOS_PRODUCER')
  })
})

describe('/api/youtube/audio Pages Function', () => {
  it('returns 400 with defensive headers for invalid video IDs', async () => {
    const res = await onRequestGet({
      request: new Request('https://daily-listening.test/api/youtube/audio?v=bad'),
      env: { ASSETS: dummyAssets },
      waitUntil: () => {},
    })
    expect(res.status).toBe(400)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toBe('sandbox')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
  })

  it('serves HEAD and cached Range 206 bytes=0-1, pins itag on If-Range, and re-resolves transparently on 403', async () => {
    const { cache } = memoryCache()
    let playerCalls = 0
    let mediaCalls = 0
    const freshUrl = `https://rr4---sn-fresh.googlevideo.com/videoplayback?itag=139&clen=4800000&expire=${FUTURE_EXPIRE}`

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/youtubei/v1/visitor_id')) return Response.json({ responseContext: { visitorData: 'CgtCacheTestVisitor' } })
      if (url.includes('/youtubei/v1/player')) {
        playerCalls++
        const targetUrl = playerCalls === 1 ? MEDIA_URL_139 : freshUrl
        return Response.json({
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: VIDEO_ID, isLive: false },
          streamingData: {
            adaptiveFormats: [
              { itag: 139, url: targetUrl, mimeType: 'audio/mp4; codecs="mp4a.40.5"', contentLength: '4800000' },
              { itag: 140, url: MEDIA_URL_140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', contentLength: '12800000' },
            ],
          },
        })
      }
      if (url === MEDIA_URL_139) {
        const range = new Headers(init?.headers).get('range')
        if (range === 'bytes=1200000-1200001') {
          return new Response('ok', { status: 206, headers: { 'Content-Range': 'bytes 1200000-1200001/4800000' } })
        }
        mediaCalls++
        if (range === 'bytes=0-1') {
          return new Response('ft', { status: 206, headers: { 'Content-Range': 'bytes 0-1/4800000', 'Content-Length': '2' } })
        }
        // Simulate signed URL expiry/403 mid-file.
        return new Response('expired', { status: 403 })
      }
      if (url === freshUrl) {
        const range = new Headers(init?.headers).get('range')
        if (range === 'bytes=1200000-1200001') {
          return new Response('ok', { status: 206, headers: { 'Content-Range': 'bytes 1200000-1200001/4800000' } })
        }
        return new Response('1234', { status: 206, headers: { 'Content-Range': 'bytes 1000-1003/4800000', 'Content-Length': '4' } })
      }
      return new Response('', { status: 404 })
    }))

    const pending: Promise<unknown>[] = []
    const ctx = (url: string, headers?: Record<string, string>) => ({
      request: new Request(url, { headers: { 'CF-Connecting-IP': '203.0.113.10', ...headers } }),
      env: { ASSETS: dummyAssets, CACHE: cache },
      waitUntil: (p: Promise<unknown>) => { pending.push(p) },
    })

    const headRes = await onRequestHead(ctx(`https://daily-listening.test/api/youtube/audio?v=${VIDEO_ID}&q=standard`))
    await Promise.all(pending)
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-type')).toBe('audio/mp4')
    expect(headRes.headers.get('content-length')).toBe('4800000')
    expect(headRes.headers.get('accept-ranges')).toBe('bytes')
    expect(headRes.headers.get('etag')).toBe(`"yt-${VIDEO_ID}-139-4800000"`)
    expect(headRes.headers.get('x-youtube-itag')).toBe('139')
    expect(playerCalls).toBe(1)

    // iOS Safari initial probe should hit Edge Cache without re-querying InnerTube.
    const probeRes = await onRequestGet(ctx(`https://daily-listening.test/api/youtube/audio?v=${VIDEO_ID}&q=standard`, {
      Range: 'bytes=0-1',
    }))
    expect(probeRes.status).toBe(206)
    expect(probeRes.headers.get('content-range')).toBe('bytes 0-1/4800000')
    expect(await probeRes.text()).toBe('ft')
    expect(playerCalls).toBe(1)

    // Unsatisfiable range returns 416 with total length.
    const oobRes = await onRequestGet(ctx(`https://daily-listening.test/api/youtube/audio?v=${VIDEO_ID}&q=standard`, {
      Range: 'bytes=9999999-10000000',
    }))
    expect(oobRes.status).toBe(416)
    expect(oobRes.headers.get('content-range')).toBe('bytes */4800000')

    // Mid-file 403 triggers transparent single re-resolve pinned to itag 139.
    const retryRes = await onRequestGet(ctx(`https://daily-listening.test/api/youtube/audio?v=${VIDEO_ID}&q=standard`, {
      Range: 'bytes=1000-1003',
      'If-Range': `"yt-${VIDEO_ID}-139-4800000"`,
    }))
    expect(retryRes.status).toBe(206)
    expect(retryRes.headers.get('x-youtube-itag')).toBe('139')
    expect(await retryRes.text()).toBe('1234')
    expect(playerCalls).toBe(2)
    expect(mediaCalls).toBeGreaterThanOrEqual(2)
  })

  it('falls back to ENGINE multi-region resolver, probes locally, and excludes regions rejected from the Pages colo', async () => {
    const { cache } = memoryCache()
    const badRegionUrl = `https://rr9---sn-apac.googlevideo.com/videoplayback?itag=140&clen=12800000&expire=${FUTURE_EXPIRE}`
    const engineFromApac: ResolvedYoutubeAudio = {
      videoId: VIDEO_ID,
      url: badRegionUrl,
      userAgent: 'TestEngineUA/1.0',
      itag: 140,
      mimeType: 'audio/mp4',
      contentLength: 12_800_000,
      profile: 'IOS_PRODUCER-0.147',
      region: 'apac',
      resolvedAt: Date.now(),
      expireAt: FUTURE_EXPIRE * 1000,
    }
    const engineFromEnam: ResolvedYoutubeAudio = {
      ...engineFromApac,
      url: MEDIA_URL_140,
      region: 'enam',
    }
    const engineFetch = vi.fn(async (input: RequestInfo | URL) => {
      const reqUrl = new URL(input instanceof Request ? input.url : String(input))
      expect(reqUrl.hostname).toBe('engine')
      expect(reqUrl.pathname).toBe('/v1/internal/youtube-audio')
      expect(reqUrl.searchParams.get('v')).toBe(VIDEO_ID)
      expect(reqUrl.searchParams.get('q')).toBe('high')
      if (reqUrl.searchParams.get('exclude') === 'apac') {
        return Response.json(engineFromEnam)
      }
      return Response.json(engineFromApac)
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/youtubei/v1/visitor_id')) return Response.json({ responseContext: { visitorData: 'CgtBotIpVisitor' } })
      if (url.includes('/youtubei/v1/player')) return Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED' } })
      if (url === badRegionUrl) return new Response('Forbidden', { status: 403 })
      if (url === MEDIA_URL_140) {
        const range = new Headers(init?.headers).get('range')
        if (range === 'bytes=1200000-1200001') {
          return new Response('ok', { status: 206, headers: { 'Content-Range': 'bytes 1200000-1200001/12800000' } })
        }
        return new Response('hi', { status: 206, headers: { 'Content-Range': 'bytes 0-1/12800000', 'Content-Length': '2' } })
      }
      return new Response('', { status: 404 })
    }))

    const res = await onRequestGet({
      request: new Request(`https://daily-listening.test/api/youtube/audio?v=${VIDEO_ID}&q=high`, {
        headers: { 'CF-Connecting-IP': '203.0.113.11', Range: 'bytes=0-1' },
      }),
      env: { ASSETS: dummyAssets, CACHE: cache, ENGINE: { fetch: engineFetch } },
      waitUntil: () => {},
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('x-youtube-itag')).toBe('140')
    expect(await res.text()).toBe('hi')
    expect(engineFetch).toHaveBeenCalledTimes(2)
  })
})

describe('Engine /v1/internal/youtube-audio regional race', () => {
  it('blocks unauthorized public requests and races regional ProviderGate stubs for the service binding', async () => {
    const { default: engineWorker } = await import(/* @vite-ignore */ engineModule) as {
      default: { fetch: (request: Request, env: unknown) => Promise<Response> }
    }
    const resolvedFromApac: ResolvedYoutubeAudio = {
      videoId: VIDEO_ID,
      url: MEDIA_URL_139,
      userAgent: 'TestUA/1.0',
      itag: 139,
      mimeType: 'audio/mp4',
      contentLength: 4_800_000,
      profile: 'VISIONOS-1.04',
      resolvedAt: Date.now(),
      expireAt: FUTURE_EXPIRE * 1000,
    }
    const hintsSeen: string[] = []
    const env = {
      ADMIN_TOKEN: 'secret-admin',
      GATE: {
        idFromName: (name: string) => name,
        get: (_id: unknown, opts?: { locationHint?: string }) => {
          const hint = opts?.locationHint ?? 'unknown'
          hintsSeen.push(hint)
          return {
            resolveYoutubeAudio: async () => (hint === 'apac' ? resolvedFromApac : null),
          }
        },
      },
    }

    const forbidden = await engineWorker.fetch(new Request(`https://public.workers.dev/v1/internal/youtube-audio?v=${VIDEO_ID}`), env)
    expect(forbidden.status).toBe(403)

    const ok = await engineWorker.fetch(new Request(`https://engine/v1/internal/youtube-audio?v=${VIDEO_ID}&q=standard`), env)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ videoId: VIDEO_ID, itag: 139 })
    expect(hintsSeen.sort()).toEqual(['apac', 'enam', 'weur', 'wnam'])
  })
})
