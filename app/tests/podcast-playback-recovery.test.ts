// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onRequestGet, onRequestHead } from '../functions/api/podcasts/audio-proxy'
import { PODCAST_STALL_MS, PodcastPlaybackHealth, directPodcastAudioUrl, freshPodcastAudioUrl, isPodcastAudioProxy } from '../src/lib/podcast-playback-health'

const origin = 'https://daily.example'
const audio = 'https://cdn.example/audio.m4a'
const route = '/api/podcasts/audio-proxy?url=' + encodeURIComponent(audio)
const ctx = (method = 'GET', headers: HeadersInit = {}, source = route) => ({
  request: new Request(origin + source, { method, headers }),
  env: { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } },
  waitUntil: () => {},
})
afterEach(() => vi.restoreAllMocks())

describe('podcast streaming proxy', () => {
  it('does not invent byte-range support when the source returns 200', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('audio', { headers: { 'Content-Type': 'application/mp4' } }))
    const r = await onRequestGet(ctx('GET', { Range: 'bytes=0-1' }))
    expect(r.status).toBe(200)
    expect(r.headers.has('accept-ranges')).toBe(false)
    expect(await r.text()).toBe('audio')
  })
  it('passes real 206 ranges and 416 lengths, ignoring Range on HEAD', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('ab', { status: 206, headers: { 'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 2-3/20', 'Content-Length': '2' } }))
      .mockResolvedValueOnce(new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */20' } }))
      .mockResolvedValueOnce(new Response(null, { headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '20' } }))
    const partial = await onRequestGet(ctx('GET', { Range: 'bytes=2-3', 'If-Range': '"v1"' }))
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 2-3/20')
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('if-range')).toBe('"v1"')
    expect(await partial.text()).toBe('ab')
    const invalid = await onRequestGet(ctx('GET', { Range: 'bytes=21-' }))
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('content-range')).toBe('bytes */20')
    const head = await onRequestHead(ctx('HEAD', { Range: 'bytes=1-2' }))
    expect(head.headers.get('content-length')).toBe('20')
    expect(new Headers(fetcher.mock.calls[2][1]?.headers).has('range')).toBe(false)
    expect(await head.text()).toBe('')
  })
  it('retries a transient upstream failure once and bypasses stale cache on a fresh retry', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response('audio', { headers: { 'Content-Type': 'audio/mp4' } }))
    const r = await onRequestGet(ctx('GET', {}, route + '&fresh=1&r=2'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1][1]?.cache).toBe('no-store')
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(await r.text()).toBe('audio')
  })
  it('reuses a validated redirect and falls back to the publisher if the CDN token expires', async () => {
    const cdn = 'https://edge.example/media.m4a'
    const stored = new Map<string, Response>()
    const context = ctx()
    const cache = {
      async match(req: RequestInfo | URL) { return stored.get(String(req instanceof Request ? req.url : req))?.clone() },
      async put(req: RequestInfo | URL, response: Response) { stored.set(String(req instanceof Request ? req.url : req), response.clone()) },
    }
    const make = () => ({ ...context, request: context.request.clone(), env: { ...context.env, CACHE: cache } })
    const response = () => {
      const result = new Response('audio', { headers: { 'Content-Type': 'audio/mp4' } })
      Object.defineProperty(result, 'url', { value: cdn })
      return result
    }
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => response())
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockImplementationOnce(async () => response())
    expect((await onRequestGet(make())).status).toBe(200)
    expect((await onRequestGet(make())).status).toBe(200)
    expect(fetcher.mock.calls.map(c => c[0])).toEqual([audio, cdn, audio])
  })
  it('retries the last verified redirect hop instead of repeating a slow tracker chain', async () => {
    const middle = 'https://tracking.example/go'
    const final = 'https://edge.example/stream.m4a'
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: middle } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: final } }))
      .mockRejectedValueOnce(new Error('upstream timeout'))
      .mockResolvedValueOnce(new Response('ok', { status: 206, headers: {
        'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-1/20', 'Content-Length': '2',
      } }))
    const checked: string[] = []
    const context = ctx('GET', { Range: 'bytes=0-1' })
    const result = await onRequestGet({ ...context, env: { ...context.env, CHECK_PUBLIC_URL: async url => { checked.push(url.href) } } })
    expect(result.status).toBe(206)
    expect(await result.text()).toBe('ok')
    expect(fetcher.mock.calls.map(c => c[0])).toEqual([audio, middle, final, final])
    expect(checked).toEqual([audio, middle, final, final])
  })
  it('caches only exact bounded public ranges; fresh, conditional, other and unbounded ranges bypass the cache', async () => {
    const stored = new Map<string, Response>()
    const make = (range: string, more: HeadersInit = {}, suffix = '') => {
      const jobs: Promise<unknown>[] = []
      const context = ctx('GET', { Range: range, ...more }, route + suffix)
      return {
        ...context, jobs, waitUntil: (p: Promise<unknown>) => jobs.push(p),
        env: { ...context.env, CACHE: {
          async match(req: RequestInfo | URL) { return stored.get(String(req instanceof Request ? req.url : req))?.clone() },
          async put(req: RequestInfo | URL, response: Response) { stored.set(String(req instanceof Request ? req.url : req), response.clone()) },
        } },
      }
    }
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const range = new Headers(init?.headers).get('range')
      const start = Number(/^bytes=(\d+)/.exec(range ?? '')?.[1] ?? '0')
      return new Response('ab', { status: 206, headers: {
        'Content-Type': 'audio/mp4', 'Content-Range': `bytes ${start}-${start+1}/100000`, 'Content-Length': '2',
        'Cache-Control': 'public, max-age=120', 'ETag': '"episode-v1"',
      } })
    })
    const first = make('bytes=0-1')
    expect(await (await onRequestGet(first)).text()).toBe('ab')
    await Promise.all(first.jobs)
    const hit = await onRequestGet(make('bytes=0-1'))
    expect(hit.status).toBe(206)
    expect(hit.headers.get('content-range')).toBe('bytes 0-1/100000')
    expect(hit.headers.get('etag')).toBe('"episode-v1"')
    expect(hit.headers.get('server-timing')).toContain('edge-hit')
    expect(await hit.text()).toBe('ab')
    expect(fetcher).toHaveBeenCalledTimes(1)
    for (const request of [make('bytes=0-1', {}, '&fresh=1'), make('bytes=0-1', { 'If-Range': '"other"' }), make('bytes=2-3'), make('bytes=0-')]) {
      await (await onRequestGet(request)).text()
      await Promise.all(request.jobs)
    }
    expect(fetcher).toHaveBeenCalledTimes(5)
    expect([...stored.keys()].filter(key => key.includes('__dtl_audio_probe')).length).toBe(2)
  })
  it('does not store a private response or falsely cache a truncated range', async () => {
    const cache = { match: vi.fn(async () => undefined), put: vi.fn(async () => {}) }
    const make = () => {
      const jobs: Promise<unknown>[] = []
      const context = ctx('GET', { Range: 'bytes=0-1' })
      return { ...context, env: { ...context.env, CACHE: cache }, waitUntil: (p: Promise<unknown>) => jobs.push(p), jobs }
    }
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('ab', { status: 206, headers: {
        'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-1/20', 'Content-Length': '2', 'Cache-Control': 'private',
      } }))
      .mockResolvedValueOnce(new Response('a', { status: 206, headers: {
        'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-1/20', 'Content-Length': '2',
      } }))
    for (let i = 0; i < 2; i++) {
      const request = make()
      const response = await onRequestGet(request)
      if (i === 0) expect(response.headers.get('cache-control')).toBe('no-store')
      await response.text()
      await Promise.all(request.jobs)
    }
    expect(cache.put).not.toHaveBeenCalled()
  })
  it('rejects malformed 206 and preserves the upstream 429 retry delay', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('audio', { status: 206, headers: { 'Content-Type': 'audio/mp4' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
    expect((await onRequestGet(ctx())).status).toBe(502)
    const r = await onRequestGet(ctx())
    expect(r.status).toBe(429)
    expect(r.headers.get('retry-after')).toBe('30')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})

describe('podcast playback recovery', () => {
  it('only retries once without real clock advancement, then reports failure', () => {
    const health = new PodcastPlaybackHealth()
    expect(health.poll(PODCAST_STALL_MS, 0)).toBeNull()
    health.start(0, 12)
    expect(health.poll(PODCAST_STALL_MS - 1, 12)).toBeNull()
    expect(health.poll(PODCAST_STALL_MS, 12)).toBe('retry')
    health.start(PODCAST_STALL_MS, 12)
    expect(health.poll(PODCAST_STALL_MS * 2, 12)).toBe('failed')
  })
  it('clock advancement, user seek, pause, and switching episodes reset the right state', () => {
    const health = new PodcastPlaybackHealth()
    health.start(0, 0)
    expect(health.poll(PODCAST_STALL_MS, 4)).toBeNull()
    health.seek(PODCAST_STALL_MS + 1, 50)
    expect(health.poll(PODCAST_STALL_MS * 2, 50)).toBeNull()
    health.cancel()
    expect(health.poll(PODCAST_STALL_MS * 3, 50)).toBeNull()
    health.reset()
    health.start(0, 50)
    expect(health.failed()).toBe('retry')
  })
  it('refreshes only a same-origin podcast proxy and retains the original enclosure', () => {
    const fresh = freshPodcastAudioUrl(route, origin, 3)
    expect(new URL(fresh, origin).searchParams.get('url')).toBe(audio)
    expect(new URL(fresh, origin).searchParams.get('fresh')).toBe('1')
    expect(isPodcastAudioProxy('https://evil.example/api/podcasts/audio-proxy', origin)).toBe(false)
    expect(freshPodcastAudioUrl('/api/youtube/audio?id=123', origin, 4)).toBe('/api/youtube/audio?id=123')
    expect(directPodcastAudioUrl(route, origin)).toBe(audio)
    for (const url of ['http://cdn.example/a.m4a', 'https://127.0.0.1/a.m4a', 'https://[::1]/a.m4a', 'https://host.local/a.m4a', 'https://user:pass@cdn.example/a.m4a', 'https://cdn.example:8443/a.m4a']) {
      expect(directPodcastAudioUrl('/api/podcasts/audio-proxy?url=' + encodeURIComponent(url), origin)).toBeNull()
    }
    expect(directPodcastAudioUrl('/api/youtube/audio?id=123', origin)).toBeNull()
  })
})
