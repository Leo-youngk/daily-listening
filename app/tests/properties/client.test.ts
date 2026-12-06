import 'fake-indexeddb/auto'
import fc from 'fast-check'
import { afterEach, expect, it, vi } from 'vitest'
import { db } from '../../src/lib/db'
import { extractChapterVocab, translatePodcastTranscript } from '../../src/lib/ai'
import { fetchJson } from '../../src/lib/http'
import { loadEntries } from '../../src/lib/dict'
import { contextCacheKey, normalizeTerm, phraseCandidates, shardKey } from '../../src/lib/lookup'
import { parseUIMetrics } from '../../src/lib/ui-metrics'

// Web Crypto is intentionally real; hashes are part of the cache identity contract.
import { webcrypto } from 'node:crypto'
vi.stubGlobal('crypto', webcrypto)
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
const letters = fc.array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'), { minLength: 1, maxLength: 15 }).map(a => a.join(''))

it('P13 dictionary normalization is idempotent and phrase candidates are unique and contain the tapped token', () => {
  fc.assert(fc.property(fc.string(), fc.array(letters, { minLength: 1, maxLength: 15 }), fc.nat(), (raw, tokens, n) => {
    expect(normalizeTerm(normalizeTerm(raw))).toBe(normalizeTerm(raw))
    const index = n % tokens.length, candidates = phraseCandidates(tokens, index)
    expect(new Set(candidates).size).toBe(candidates.length)
    expect(candidates).toContain(tokens[index])
    expect(candidates.every(phrase => phrase.split(' ').length <= 3 && phrase.split(' ').includes(tokens[index]))).toBe(true)
    expect(contextCacheKey(tokens[index], index, tokens.join(' '), 'v1')).not.toBe(contextCacheKey(tokens[index], index, tokens.join(' '), 'v2'))
  }))
})

it('P14 dictionary loading selects requested entries, shares successful fetches, and retries failed shards', async () => {
  await fc.assert(fc.asyncProperty(letters, fc.integer({ min: 0, max: 3 }), async (suffix, failures) => {
    vi.resetModules()
    const { loadEntries: load } = await import('../../src/lib/dict')
    const term = 'qzx' + suffix, entry = { lemma: term, senses: [{ pos: 'n', zh: '词义' }] }
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => ++calls <= failures ? new Response(null, { status: 503 }) : Response.json({ entries: { [term]: entry, unrelated: entry } })))
    for (let n = 0; n < failures; n++) expect((await load([term])).size).toBe(0)
    expect(await load([term])).toEqual(new Map([[term, entry]]))
    expect(await load([term, term])).toEqual(new Map([[term, entry]]))
    expect(calls).toBe(failures + 1)
  }), { numRuns: 30 })
  // Keep the public function and sharding contract exercised by the type checker too.
  expect(shardKey('apple')).toBe('ap')
  expect(typeof loadEntries).toBe('function')
})

it('P15 translating random missing subsets preserves IDs, English, timestamps, Chinese and bounded progress', async () => {
  vi.stubGlobal('crypto', webcrypto)
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 160 }), fc.nat(), async (already, nonce) => {
    const original = already.map((done, n) => ({ i: 2 * n + 1, start: n / 3, end: n / 3 + 0.2, en: `Sentence ${n}.`, zh: done ? `已有中文${n}` : '' }))
    let active = 0, peak = 0
    const sent: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const rows = JSON.parse(String(init.body)).sentences as typeof original
      expect(rows.length).toBeLessThanOrEqual(48)
      sent.push(...rows.map(row => row.i)); active++; peak = Math.max(active, peak)
      await Promise.resolve(); active--
      return Response.json({ sentences: [...rows].reverse().map(row => ({ ...row, start: 999, en: 'WRONG', zh: `翻译${row.i}` })) })
    }))
    const counts: number[] = []
    const result = await translatePodcastTranscript({ title: `property-${nonce}-${already.join('')}`, sentences: original, keywords: [{ term: 'keep', def: '保留' }] }, undefined, partial => { counts.push(partial.sentences.filter(s => s.zh).length) })
    expect(result.sentences).toEqual(original.map(row => ({ ...row, zh: row.zh || `翻译${row.i}` })))
    expect(sent.every(i => !original.find(row => row.i === i)!.zh)).toBe(true)
    expect(peak).toBeLessThanOrEqual(3)
    expect(counts.every((n, i) => i === 0 || n > counts[i - 1])).toBe(true)
    expect(result.keywords).toEqual([{ term: 'keep', def: '保留' }])
  }), { numRuns: 100 })
})

it('P16 vocabulary cache uses the complete text instead of its 120-character prefix and length', async () => {
  vi.stubGlobal('crypto', webcrypto)
  await db.aiCache.clear()
  await fc.assert(fc.asyncProperty(letters, async word => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      return Response.json({ items: [{ term: body.text, lemma: 'test' }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const prefix = 'a'.repeat(120), common = { chapterTitle: word, knownWords: [] }
    const first = await extractChapterVocab({ ...common, text: prefix + 'A' })
    const second = await extractChapterVocab({ ...common, text: prefix + 'B' })
    expect(first[0].term).toBe(prefix + 'A')
    expect(second[0].term).toBe(prefix + 'B')
    // Random repeated words may already be cached; distinct texts must still remain distinct.
  }), { numRuns: 50 })
})

it('P17 cancelled requests cause zero network calls, independent of retry budget', async () => {
  await fc.assert(fc.asyncProperty(fc.nat({ max: 5 }), fc.string(), async (retries, reason) => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true })); vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController(); controller.abort(reason)
    await expect(fetchJson('/test', { signal: controller.signal, retries })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  }))
})

it('P18 metrics strip arbitrary extra content and reject every invalid numeric measure', () => {
  fc.assert(fc.property(fc.jsonValue(), fc.constantFrom(-1, NaN, Infinity, 1000001), (secret, invalid) => {
    const input = { version: 'test', page: 'programs', theme: 'light', inputs: 1, inputPaintMax: 2, eventDurationMax: 3, scrollFrames: 4, slowFrames: 0, frameMax: 5, longTasks: 0, longTaskMax: 0 }
    expect(parseUIMetrics({ ...input, secret })).toEqual(input)
    expect(parseUIMetrics({ ...input, inputs: invalid })).toBeNull()
  }))
})

it('P31 transient caption errors retry once and completed Chinese never triggers another request', async () => {
  vi.stubGlobal('crypto', webcrypto)
  let caseId = 0
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 96 }), fc.constantFrom(408, 500, 502, 503), async (count, status) => {
    const attempts = new Map<number, number>()
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const rows = JSON.parse(String(init.body)).sentences as Array<{ i: number }>
      const key = rows[0].i, attempt = (attempts.get(key) ?? 0) + 1
      attempts.set(key, attempt)
      return attempt === 1 ? Response.json({ error: 'temporary' }, { status }) : Response.json({ sentences: rows.map(row => ({ i: row.i, zh: '中文' })) })
    })
    vi.stubGlobal('fetch', fetchMock)
    const input = { title: `retry-property-${caseId++}`, sentences: Array.from({ length: count }, (_, i) => ({ i, start: i, end: i + 1, en: `Line ${i}.`, zh: '' })), keywords: [] }
    const result = await translatePodcastTranscript(input)
    expect([...attempts.values()].every(value => value === 2)).toBe(true)
    expect(result.sentences.every(s => s.zh === '中文')).toBe(true)
    const calls = fetchMock.mock.calls.length
    expect(await translatePodcastTranscript({ ...input, ...result })).toMatchObject(result)
    expect(fetchMock.mock.calls.length).toBe(calls)
  }), { numRuns: 40 })
})

it('P32 memory and persisted AI cache both expire; changing the requested vocabulary limit changes identity', async () => {
  vi.stubGlobal('crypto', webcrypto)
  let caseId = 0
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 100000 }), async advance => {
    const request = { chapterTitle: `ttl-property-${caseId++}`, text: 'A complete chapter for testing cache expiry.', knownWords: [], limit: 5 }
    let now = 1700000000000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let version = 0
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [{ term: `version-${++version}`, lemma: 'test' }] })))
    expect((await extractChapterVocab(request))[0].term).toBe('version-1')
    now += advance
    expect((await extractChapterVocab(request))[0].term).toBe('version-1')
    expect((await extractChapterVocab({ ...request, limit: 10 }))[0].term).toBe('version-2')
    now += 31 * 86400000
    expect((await extractChapterVocab(request))[0].term).toBe('version-3')
    vi.restoreAllMocks()
  }), { numRuns: 40 })
})

it('P38 SSE decoding retains Chinese and parsed results across arbitrary UTF-8 byte boundaries', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const { explainSentenceStream } = await import('../../src/lib/ai')
  let caseId = 0
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 70 }), async chunkSize => {
    const raw = '[TRANSLATION]\n中文不会丢失。\n[BACKBONE]\nWe continue.'
    const encoded = new TextEncoder().encode(`data: ${JSON.stringify({ type: 'delta', text: raw })}\n\n`)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start(controller) {
      for (let offset = 0; offset < encoded.length; offset += chunkSize) controller.enqueue(encoded.slice(offset, offset + chunkSize))
      controller.close()
    } }))))
    const result = await explainSentenceStream({ sentence: `SSE boundary property ${caseId++}.` }, () => {})
    expect(result.translation).toBe('中文不会丢失。')
    expect(result.backbone).toBe('We continue.')
  }), { numRuns: 70 })
})
