// @vitest-environment node
import fc from 'fast-check'
import { afterEach, expect, it, vi } from 'vitest'
import { assertPublicHttpUrl, fetchPublicHttpUrl } from '../../functions/_lib/cf-ai'
import { onRequestGet, onRequestHead } from '../../functions/api/podcasts/audio-proxy'
import type { CfPagesContext } from '../../functions/_lib/cf-ai'
import { parseAudioRange, AUDIO_CHUNK_CACHE, audioChunkKey, cachedAudioResponse, writeAudioMeta } from '../../src/lib/audio-cache'
import { memoryCaches } from '../helpers/audio-cache'

const octet = fc.integer({ min: 0, max: 255 })
const privateIp = fc.tuple(fc.constantFrom(10, 127, 0, 192, 172, 169, 100), octet, octet, octet).map(([a, b, c, d]) => [a,
  a === 192 ? 168 : a === 172 ? 16 + b % 16 : a === 169 ? 254 : a === 100 ? 64 + b % 64 : b, c, d])
const privateUrls = privateIp.map(ip => {
  const v4 = ip.join('.'), integer = ip.reduce((n, part) => n * 256 + part, 0)
  return [`http://${v4}`, `http://${integer}`, `http://0x${integer.toString(16)}`, `http://[::ffff:${v4}]`, `http://[::ffff:${(ip[0] * 256 + ip[1]).toString(16)}:${(ip[2] * 256 + ip[3]).toString(16)}]`]
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('P07 private IPv4 remains blocked under decimal, hex and IPv4-mapped IPv6 representations', () => {
  fc.assert(fc.property(privateUrls, urls => { for (const url of urls) expect(() => assertPublicHttpUrl(url)).toThrow() }), { numRuns: 1000 })
})

it('P08 restricted hostnames cannot bypass checks using a final DNS dot', () => {
  fc.assert(fc.property(fc.constantFrom('localhost', 'a.local', 'a.internal', 'a.localhost'), fc.boolean(), (host, dot) => {
    expect(() => assertPublicHttpUrl(`http://${host}${dot ? '.' : ''}/feed`)).toThrow()
  }))
})

it('P09 no redirect hop to a private address is fetched', async () => {
  await fc.assert(fc.asyncProperty(privateUrls, fc.integer({ min: 0, max: 4 }), async (urls, hops) => {
    const visited: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      visited.push(url)
      return new Response(null, { status: 302, headers: { Location: visited.length <= hops ? `/hop/${visited.length}` : urls[0] } })
    }))
    await expect(fetchPublicHttpUrl('https://feeds.example/start')).rejects.toThrow()
    expect(visited).toHaveLength(hops + 1)
    expect(visited.every(url => new URL(url).hostname === 'feeds.example')).toBe(true)
  }))
})

it('P10 audio proxy preserves real byte ranges, validators, status, bytes and HEAD bodylessness', async () => {
  await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 1, maxLength: 1000 }), fc.boolean(), async (bytes, head) => {
    const end = 4 + bytes.length - 1
    const total = end + 96
    const range = `bytes=4-${end}`
    const contentRange = `bytes 4-${end}/${total}`
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('range')).toBe(head ? null : range)
      expect(new Headers(init.headers).get('if-range')).toBe(head ? null : '"v1"')
      expect(init.redirect).toBe('manual')
      return new Response(head ? null : bytes, { status: head ? 200 : 206, headers: {
        'Content-Length': String(head ? total : bytes.length),
        ...(head ? {} : { 'Content-Range': contentRange }), ETag: '"v1"',
      } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const context: CfPagesContext = { request: new Request('https://app.example/api?url=https://audio.example/file', { method: head ? 'HEAD' : 'GET', headers: { Range: range, 'If-Range': '"v1"' } }), env: { ASSETS: { fetch: async () => new Response() } }, waitUntil() {} }
    const result = await (head ? onRequestHead(context) : onRequestGet(context))
    expect(result.status).toBe(head ? 200 : 206)
    expect(result.headers.get('content-range')).toBe(head ? null : contentRange)
    expect(result.headers.get('etag')).toBe('"v1"')
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(head ? new Uint8Array() : bytes)
  }), { numRuns: 100 })
})

it('P10b audio proxy never copies upstream framing onto its own error text body', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>' + 'x'.repeat(5000) + '</html>', {
    status: 404,
    headers: { 'Content-Type': 'text/html', 'Content-Length': '5013' },
  })))
  const context: CfPagesContext = {
    request: new Request('https://app.example/api?url=https://audio.example/missing'),
    env: { ASSETS: { fetch: async () => new Response() } },
    waitUntil() {},
  }
  const result = await onRequestGet(context)
  expect(result.status).toBe(404)
  expect(result.headers.get('content-length')).toBeNull()
  expect(result.headers.get('content-type')).toBe('text/plain; charset=utf-8')
  expect(await result.text()).toBe('Upstream audio error (404)')
})

it('P11 every accepted audio range is bounded, inclusive and equal to a linear byte selection', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 100000 }), fc.nat({ max: 200000 }), fc.nat({ max: 200000 }), (size, start, end) => {
    const range = parseAudioRange(`bytes=${start}-${end}`, size)
    const expected = start < size && end >= start ? { start, end: Math.min(end, size - 1) } : null
    expect(range).toEqual(expected)
    const suffix = parseAudioRange(`bytes=-${end}`, size)
    expect(suffix).toEqual(end > 0 ? { start: Math.max(0, size - end), end: size - 1 } : null)
  }), { numRuns: 1000 })
})

it('P12 incomplete cached audio never returns a complete 200 response', async () => {
  await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 1, maxLength: 300 }), async bytes => {
    const caches = memoryCaches(); vi.stubGlobal('caches', caches)
    const url = 'https://audio.example/file', cache = await caches.open(AUDIO_CHUNK_CACHE)
    await writeAudioMeta(cache, { url, slug: 'test', quality: 'standard', bytes: bytes.length * 2, type: 'audio/mpeg', etag: null, complete: false, pinned: false, at: 1 })
    await cache.put(audioChunkKey(url, 0), new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } }))
    expect(await cachedAudioResponse(new Request(url))).toBeNull()
    const response = await cachedAudioResponse(new Request(url, { headers: { Range: 'bytes=0-' } }))
    expect(response?.status).toBe(206)
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes)
    expect(await cachedAudioResponse(new Request(url, { headers: { Range: `bytes=${bytes.length}-` } }))).toBeNull()
    const head = await cachedAudioResponse(new Request(url, { method: 'HEAD', headers: { Range: 'bytes=0-' } }))
    expect(head?.status).toBe(206)
    expect(await head!.text()).toBe('')
  }), { numRuns: 100 })
})
