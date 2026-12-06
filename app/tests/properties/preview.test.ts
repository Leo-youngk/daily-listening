// @vitest-environment node
import fc from 'fast-check'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, previewCache } from '../../../server'
import type { CfEnv } from '../../functions/_lib/cf-ai'
import { onRequestPost as translate } from '../../functions/api/ai/translate-podcast'
import { onRequestPost as transcribe } from '../../functions/api/ai/transcribe-podcast'
import { onRequestGet as search } from '../../functions/api/podcasts/search'
import { onRequestGet as youtube } from '../../functions/api/youtube/import'

const nativeFetch = globalThis.fetch
const assets = { fetch: async () => new Response(null, { status: 404 }) }
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

async function withServer(env: Partial<CfEnv>, run: (origin: string) => Promise<void>) {
  const server = createApp(env).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  try {
    const address = server.address()
    if (typeof address !== 'object' || !address) throw new Error('Missing listener')
    await run(`http://127.0.0.1:${address.port}`)
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())) }
}

it('P22 preview and production return identical contracts for malformed input and empty searches', async () => {
  const variants = [
    { path: '/api/ai/translate-podcast', method: 'POST', body: { sentences: [] }, handler: translate },
    { path: '/api/ai/transcribe-podcast', method: 'POST', body: { audioBase64: 'AA==' }, handler: transcribe },
    { path: '/api/podcasts/search?q=', method: 'GET', body: undefined, handler: search },
    { path: '/api/youtube/import?url=invalid', method: 'GET', body: undefined, handler: youtube },
  ]
  await withServer({ ASSETS: assets }, async origin => {
    await fc.assert(fc.asyncProperty(fc.constantFrom(...variants), async variant => {
      const request = new Request(origin + variant.path, { method: variant.method, headers: { 'Content-Type': 'application/json' }, body: variant.body ? JSON.stringify(variant.body) : undefined })
      const direct = await variant.handler({ request: request.clone(), env: { ASSETS: assets }, waitUntil() {} })
      const adapted = await nativeFetch(request)
      expect(adapted.status).toBe(direct.status)
      expect(await adapted.text()).toBe(await direct.text())
    }), { numRuns: 30 })
  })
})

it('P23 preview preserves streaming explanations and audio Range/HEAD response semantics', async () => {
  const run = async () => ({ response: '[TRANSLATION]\n你好。\n[BACKBONE]\nHello.' })
  await withServer({ AI: { run }, ASSETS: assets, CHECK_PUBLIC_URL: async () => {} }, async origin => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 1, maxLength: 300 }), fc.boolean(), async (bytes, head) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(head ? null : bytes, { status: 206, headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`, 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes.length) } })))
      const audio = await nativeFetch(origin + '/api/podcasts/audio-proxy?url=https://audio.example/file', { method: head ? 'HEAD' : 'GET', headers: { Range: 'bytes=0-' } })
      expect(audio.status).toBe(206)
      expect(audio.headers.get('content-range')).toBe(`bytes 0-${bytes.length - 1}/${bytes.length}`)
      expect(new Uint8Array(await audio.arrayBuffer())).toEqual(head ? new Uint8Array() : bytes)
    }), { numRuns: 30 })
    const response = await nativeFetch(origin + '/api/ai/explain-sentence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sentence: 'Hello world.', stream: true }) })
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(await response.text()).toContain('你好。')
  })
})

it('P24 bounded preview cache agrees with a timestamped reference model after arbitrary operations', async () => {
  const operation = fc.record({ type: fc.constantFrom('put', 'get', 'tick'), key: fc.constantFrom('a', 'b', 'c'), n: fc.nat({ max: 10 }) })
  await fc.assert(fc.asyncProperty(fc.array(operation, { maxLength: 60 }), async operations => {
    const cache = previewCache(), model = new Map<string, { value: string; expires: number }>()
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    for (const op of operations) {
      const url = 'https://cache.example/' + op.key
      if (op.type === 'tick') now += op.n * 1000
      else if (op.type === 'put') {
        await cache.put(url, new Response(String(op.n), { headers: { 'Cache-Control': 'max-age=3' } }))
        model.set(url, { value: String(op.n), expires: now + 3000 })
      } else {
        const expected = model.get(url)
        const response = await cache.match(url)
        expect(await response?.text()).toBe(expected && expected.expires > now ? expected.value : undefined)
      }
    }
    vi.restoreAllMocks()
  }), { numRuns: 150 })
})

it('P25 local Gemini transcription remains available when Ling is configured without Workers AI', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1024, max: 8192 }), async length => {
    const fetchMock = vi.fn(async () => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ sentences: [{ start: 0, end: 2, en: 'Hello.', zh: '你好。' }], keywords: [] }) }] } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const response = await transcribe({ request: new Request('https://app.example/api', { method: 'POST', body: JSON.stringify({ audioBase64: Buffer.alloc(length).toString('base64') }) }), env: { ASSETS: assets, LING_API_KEY: 'test', GEMINI_API_KEY: 'test' }, waitUntil() {} })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ sentences: [{ en: 'Hello.', zh: '你好。' }] })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  }), { numRuns: 40 })
})

it('P39 explanation cache distinguishes surrounding context and book title', async () => {
  const { onRequestPost: explain } = await import('../../functions/api/ai/explain-sentence')
  await fc.assert(fc.asyncProperty(fc.string({ minLength: 1, maxLength: 60 }), async suffix => {
    let calls = 0
    const env: CfEnv = { ASSETS: assets, CACHE: previewCache(), AI: { run: async () => ({ response: `[TRANSLATION]\n中文${++calls}\n[BACKBONE]\nWe continue.` }) } }
    const invoke = async (context: string, title: string) => {
      const pending: Promise<unknown>[] = []
      const response = await explain({ request: new Request('https://app.example/api', { method: 'POST', body: JSON.stringify({ sentence: 'We continue.', surroundingContext: context, bookTitle: title, stream: false }) }), env, waitUntil(promise) { pending.push(promise) } })
      await Promise.all(pending)
      return response.json()
    }
    expect(await invoke('A' + suffix, 'Title')).toMatchObject({ parsed: { translation: '中文1' } })
    expect(await invoke('B' + suffix, 'Title')).toMatchObject({ parsed: { translation: '中文2' } })
    expect(await invoke('B' + suffix, 'Other title')).toMatchObject({ parsed: { translation: '中文3' } })
    expect(await invoke('B' + suffix, 'Other title')).toMatchObject({ parsed: { translation: '中文3' } })
    expect(calls).toBe(3)
  }), { numRuns: 40 })
})
