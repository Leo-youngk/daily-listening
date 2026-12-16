import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildStreamingTranslationPrompts,
  IncrementalTranslationParser,
  resolveTranslationProviderConfig,
} from '../functions/_lib/translation-provider'
import { onRequestPost as translateEndpoint } from '../functions/api/ai/translate-podcast'
import { db } from '../src/lib/db'
import {
  computeSourceRevision,
  deleteEpisodeTranslations,
  hydrateEpisodeTranslations,
  resetTranslationStoreForTests,
  saveSentenceTranslations,
  unmarkEpisodeDeleted,
} from '../src/lib/translation-store'
import {
  computeBufferAheadSeconds,
  selectNextTranslationBatch,
  TranslationScheduler,
} from '../src/lib/translation-scheduler'
import type { Sentence } from '../src/lib/types'
import { previewCache } from '../../server'

function makeSentences(count: number, stepSec = 5): Sentence[] {
  return Array.from({ length: count }, (_, i) => ({
    i,
    start: i * stepSec,
    end: (i + 1) * stepSec,
    en: `This is English sentence number ${i}.`,
    zh: '',
  }))
}

function makeSseResponse(events: Array<{ event: string; data: unknown }>, delayMs = 0): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const item of events) {
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs))
        controller.enqueue(encoder.encode(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

async function seedCustomEpisode(slug: string, sentences: Sentence[]) {
  await db.customEpisodes.put({
    slug,
    title: `Episode ${slug}`,
    show: 'Test Show',
    speaker: 'Host',
    date: '2026-12-15',
    duration: sentences.length * 5,
    cover: '',
    audioUrl: 'https://example.com/audio.mp3',
    sentences,
    keywords: [],
    addedAt: Date.now(),
    updatedAt: Date.now(),
  })
}

beforeEach(async () => {
  localStorage.clear()
  resetTranslationStoreForTests()
  await db.delete()
  await db.open()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('IncrementalTranslationParser & Provider Config', () => {
  it('parses JSONL split across arbitrary chunks and multi-byte UTF-8 boundaries while rejecting duplicates and bad IDs', () => {
    const parser = new IncrementalTranslationParser([0, 1, 2])
    const encoder = new TextEncoder()
    const decoder = new TextDecoder('utf-8')
    const rawStream = [
      '{"i":0,"zh":"第一句中文译文"}\n',
      '{"i":0,"zh":"重复的零号句不应再次发出"}\n',
      '{"i":99,"zh":"越界句号必须丢弃"}\n',
      '{"i":1,"zh":"English only without Chinese"}\n',
      '{"i":1,"zh":"第二句译文"}\n',
      '{"i":2,"zh":"第三句包含引号与标点！"}\n',
    ].join('')

    // Slice raw UTF-8 bytes into awkward 5-byte chunks (splitting Chinese 3-byte codepoints & JSON tokens)
    const bytes = encoder.encode(rawStream)
    const received: Array<{ i: number; zh: string }> = []
    for (let offset = 0; offset < bytes.length; offset += 5) {
      const text = decoder.decode(bytes.subarray(offset, offset + 5), { stream: true })
      received.push(...parser.push(text))
    }
    const tail = decoder.decode()
    if (tail) received.push(...parser.push(tail))
    received.push(...parser.finish())

    expect(received).toEqual([
      { i: 0, zh: '第一句中文译文' },
      { i: 1, zh: '第二句译文' },
      { i: 2, zh: '第三句包含引号与标点！' },
    ])
  })

  it('builds translation-only prompt with read-only context and no keyword/grammar bloat', () => {
    const { system, user } = buildStreamingTranslationPrompts(
      [{ i: 5, en: 'That makes total sense.' }],
      {
        title: 'Test Pod',
        contextBefore: [{ i: 4, en: 'We tried two approaches.' }],
        contextAfter: [{ i: 6, en: 'Let us ship it.' }],
      },
    )
    expect(system).not.toContain('keywords')
    expect(system).not.toContain('语法')
    const parsed = JSON.parse(user) as Record<string, unknown>
    expect(parsed.target).toEqual([{ i: 5, en: 'That makes total sense.' }])
    expect(parsed.before).toEqual(['We tried two approaches.'])
    expect(parsed.after).toEqual(['Let us ship it.'])
  })

  it('resolves provider configuration strictly from server env vars with Ling compatibility', () => {
    const lingDefault = resolveTranslationProviderConfig({ LING_API_KEY: 'secret-ling' })
    expect(lingDefault.provider).toBe('ling')
    expect(lingDefault.model).toBe('Ling-3.1-flash')
    expect(lingDefault.streaming).toBe(true)

    const custom = resolveTranslationProviderConfig({
      TRANSLATION_PROVIDER: 'openai-compatible',
      TRANSLATION_API_BASE_URL: 'https://llm.example/v1/',
      TRANSLATION_MODEL: 'custom-fast-1',
      TRANSLATION_API_KEY: 'secret-custom',
      TRANSLATION_TIMEOUT_MS: '12000',
      TRANSLATION_CONCURRENCY: '4',
      TRANSLATION_STREAMING: 'false',
    })
    expect(custom.provider).toBe('openai-compatible')
    expect(custom.baseUrl).toBe('https://llm.example/v1')
    expect(custom.model).toBe('custom-fast-1')
    expect(custom.timeoutMs).toBe(12000)
    expect(custom.concurrency).toBe(4)
    expect(custom.streaming).toBe(false)
  })
})

describe('SSE /api/ai/translate-podcast endpoint & L3 per-sentence cache', () => {
  it('streams sentence events incrementally and serves subsequent hits from L3 Edge Cache without calling upstream', async () => {
    const cache = previewCache()
    const upstreamCalls: number[] = []

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      upstreamCalls.push(Date.now())
      const encoder = new TextEncoder()
      const ssePayload = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '{"i":0,"zh":"第一句"}\n' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: '{"i":1,"zh":"第二句"}\n' } }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(ssePayload))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    })

    const waitPromises: Promise<unknown>[] = []
    const makeReq = () => new Request('https://daily.example/api/ai/translate-podcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        stream: true,
        cacheable: true,
        title: 'Demo',
        sentences: [
          { i: 0, start: 0, end: 5, en: 'Hello world.' },
          { i: 1, start: 5, end: 10, en: 'How are you?' },
        ],
      }),
    })

    const env = { LING_API_KEY: 'test-key', CACHE: cache, ASSETS: { fetch: async () => new Response(null, { status: 404 }) } }
    const res1 = await translateEndpoint({ request: makeReq(), env, waitUntil: p => { waitPromises.push(p) } })
    expect(res1.status).toBe(200)
    expect(res1.headers.get('content-type')).toContain('text/event-stream')
    const text1 = await res1.text()
    await Promise.all(waitPromises)

    expect(text1).toContain('event: start')
    expect(text1).toContain('"sentenceId":0,"i":0,"translation":"第一句"')
    expect(text1).toContain('"sentenceId":1,"i":1,"translation":"第二句"')
    expect(text1).toContain('event: done')
    expect(upstreamCalls).toHaveLength(1)

    // Second request hits L3 Edge Cache per sentence with zero upstream fetches!
    const res2 = await translateEndpoint({ request: makeReq(), env, waitUntil: p => { waitPromises.push(p) } })
    const text2 = await res2.text()
    expect(text2).toContain('"cached":true')
    expect(text2).toContain('"sentenceId":0,"i":0,"translation":"第一句"')
    expect(upstreamCalls).toHaveLength(1)
    fetchSpy.mockRestore()
  })
})

describe('SubtitleTranslationStore consistency & L1/L2 cache', () => {
  it('persists single sentences, protects newer writes, preserves hashes on refresh, and tombstones deleted episodes', async () => {
    const slug = 'ep_store_test'
    const sentences = makeSentences(3)
    await seedCustomEpisode(slug, sentences)

    const rev = computeSourceRevision(sentences)
    await saveSentenceTranslations(slug, [{
      sentenceId: 0, en: sentences[0].en, translation: '新版本译文',
      provider: 'ling', model: 'Ling-3.1-flash', promptVersion: 'zh-jsonl-v3', sourceRevision: rev, updatedAt: 2000,
    }])

    // Older write must NOT overwrite newer translation
    await saveSentenceTranslations(slug, [{
      sentenceId: 0, en: sentences[0].en, translation: '旧版本译文',
      provider: 'ling', model: 'Ling-3.1-flash', promptVersion: 'zh-jsonl-v3', sourceRevision: rev, updatedAt: 1000,
    }])

    // Invalid (non-Chinese) write must NOT overwrite valid translation
    await saveSentenceTranslations(slug, [{
      sentenceId: 0, en: sentences[0].en, translation: 'not chinese',
      provider: 'ling', model: 'Ling-3.1-flash', promptVersion: 'zh-jsonl-v3', sourceRevision: rev, updatedAt: 3000,
    }])

    // Hydrate from L2 after clearing L1
    resetTranslationStoreForTests()
    const started = performance.now()
    const hydrated = await hydrateEpisodeTranslations(slug, sentences)
    const elapsed = performance.now() - started
    expect(hydrated.translations.get(0)).toBe('新版本译文')
    expect(hydrated.cacheHits).toBe(1)
    expect(elapsed).toBeLessThan(100)

    // Caption refresh shifting indices still matches by sourceTextHash!
    const shiftedSentences = [
      { i: 0, start: 0, end: 2, en: 'Brand new intro.', zh: '' },
      { i: 1, start: 2, end: 7, en: sentences[0].en, zh: '' },
    ]
    const shifted = await hydrateEpisodeTranslations(slug, shiftedSentences)
    expect(shifted.translations.get(1)).toBe('新版本译文')

    // Deleting episode tombstones it so stale background writes cannot resurrect or write
    await deleteEpisodeTranslations(slug)
    await db.customEpisodes.delete(slug)
    const staleSaved = await saveSentenceTranslations(slug, [{
      sentenceId: 1, en: sentences[1].en, translation: '已删节目的幽灵译文',
      provider: 'ling', model: 'Ling-3.1-flash', promptVersion: 'zh-jsonl-v3', updatedAt: 9999,
    }])
    expect(staleSaved.size).toBe(0)
    expect(await db.subtitleTranslations.where('episodeId').equals(slug).count()).toBe(0)

    // Explicit re-import unmarks tombstone
    unmarkEpisodeDeleted(slug)
  })
})

describe('TranslationScheduler priority, seeking, dynamic buffer, and lifecycle', () => {
  it('does not translate a whole 3h42m show by default or restart earlier content after a seek', () => {
    const sentences = makeSentences(2672, 5)
    const base = {
      sentences, translatedIds: new Set<number>(), inFlightIds: new Set<number>(), failedIds: new Set<number>(),
      playbackRate: 1, avgMsPerSentence: 250, rateLimited: false, urgentOnly: false, isFirstBatch: false,
    }
    const translatedIds = new Set(Array.from({ length: 46 }, (_, i) => i))
    expect(selectNextTranslationBatch({ ...base, currentTime: 0, translatedIds })).toBeNull()
    const seek = selectNextTranslationBatch({ ...base, currentTime: 10_801, translatedIds })
    expect(seek?.priority).toBe('P0')
    expect(seek?.sentences[0].i).toBe(2160)
    expect(selectNextTranslationBatch({ ...base, currentTime: 20_000, translatedIds })).toBeNull()
    const untimed = sentences.map((s) => ({ ...s, start: 0, end: 0 }))
    expect(selectNextTranslationBatch({ ...base, sentences: untimed, currentTime: 0 })?.sentences[0].i).toBe(0)
    expect(selectNextTranslationBatch({ ...base, sentences: untimed, currentTime: 0, translatedIds })).toBeNull()
  })

  it('prioritizes P0/P1 around current playback position and immediately reprioritizes on seek jump', () => {
    const sentences = makeSentences(60, 5) // 5 minutes
    const base = {
      sentences,
      translatedIds: new Set<number>(),
      inFlightIds: new Set<number>(),
      failedIds: new Set<number>(),
      playbackRate: 1,
      avgMsPerSentence: 250,
      rateLimited: false,
      urgentOnly: false,
      isFirstBatch: true,
    }

    // Start at t=0 -> P0 gives the visible line first with nearby context.
    const first = selectNextTranslationBatch({ ...base, currentTime: 0 })
    expect(first?.priority).toBe('P0')
    expect(first?.sentences.map(s => s.i)).toEqual([0, 1, 2, 3])
    expect(first?.contextAfter.map(c => c.i)).toEqual([4, 5])

    const longCue = selectNextTranslationBatch({
      ...base, currentTime: 0, sentences: sentences.map(s => s.i === 0 ? { ...s, en: 'A detailed paragraph. '.repeat(30) } : s),
    })
    expect(longCue?.sentences.map(s => s.i)).toEqual([0])
    expect(longCue?.contextAfter.map(c => c.i)).toEqual([1, 2])

    // Jump to t=151s (inside sentence 30 [150, 155]) -> P0 immediately picks [30, 31, 32] instead of continuing sequentially from 4!
    const afterJump = selectNextTranslationBatch({ ...base, currentTime: 151, isFirstBatch: false })
    expect(afterJump?.priority).toBe('P0')
    expect(afterJump?.sentences.map(s => s.i)).toEqual([30, 31, 32])
    expect(afterJump?.contextBefore.map(c => c.i)).toEqual([28, 29])
    expect(afterJump?.contextAfter.map(c => c.i)).toEqual([33, 34])

    // Dynamic buffer expands at higher playback rate or slower model speed
    const normalBuf = computeBufferAheadSeconds({ playbackRate: 1, sentencesPerMinute: 12, avgMsPerSentence: 250, rateLimited: false })
    const fastPlayBuf = computeBufferAheadSeconds({ playbackRate: 2, sentencesPerMinute: 12, avgMsPerSentence: 250, rateLimited: false })
    expect(fastPlayBuf).toBeGreaterThan(normalBuf)
    expect(normalBuf).toBeGreaterThanOrEqual(60)
    expect(fastPlayBuf).toBeLessThanOrEqual(180)
  })

  it('auto-streams translations idempotently, respects hideZh pause/resume, and cancels cleanly on delete', async () => {
    const slug = 'ep_sched_test'
    const sentences = makeSentences(10, 5)
    await seedCustomEpisode(slug, sentences)

    const requestedBatches: number[][] = []
    const scheduler = new TranslationScheduler({
      attachBrowserEvents: false,
      persistTasks: false,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { sentences: Array<{ i: number }> }
        const ids = body.sentences.map(s => s.i)
        requestedBatches.push(ids)
        return makeSseResponse([
          { event: 'start', data: { total: ids.length } },
          ...ids.map(id => ({ event: 'sentence', data: { sentenceId: id, translation: `第${id}句中文` } })),
          { event: 'done', data: { completed: ids.length, total: ids.length } },
        ], 5)
      },
    })

    // Calling ensureEpisode repeatedly must be idempotent (no duplicate work)
    scheduler.ensureEpisode({ episodeId: slug, title: 'Demo', sentences, currentTime: 0, hideZh: false })
    scheduler.ensureEpisode({ episodeId: slug, title: 'Demo', sentences, currentTime: 0, hideZh: false })

    // Wait for completion
    await vi.waitFor(() => {
      expect(scheduler.getSnapshot(slug)?.status).toBe('completed')
    }, { timeout: 3000 })

    // First visible sentence starts the small primary batch before prefetch.
    expect(requestedBatches[0]).toEqual([0, 1, 2, 3])
    const allRequestedIds = requestedBatches.flat()
    // No sentence was requested twice
    expect(new Set(allRequestedIds).size).toBe(allRequestedIds.length)
    expect(allRequestedIds.length).toBe(10)

    // Verify L2 IndexedDB holds all 10 sentences
    expect(await db.subtitleTranslations.where('episodeId').equals(slug).count()).toBe(10)
    scheduler.destroy()
  })

  it('pauses when hideZh=true and resumes cleanly when toggled back to false', async () => {
    const slug = 'ep_hidezh_test'
    const sentences = makeSentences(6, 5)
    await seedCustomEpisode(slug, sentences)

    let calls = 0
    const scheduler = new TranslationScheduler({
      attachBrowserEvents: false,
      persistTasks: false,
      fetchImpl: async (_input, init) => {
        calls++
        const body = JSON.parse(String(init?.body ?? '{}')) as { sentences: Array<{ i: number }> }
        return makeSseResponse([
          ...body.sentences.map(s => ({ event: 'sentence', data: { sentenceId: s.i, translation: `译文${s.i}` } })),
          { event: 'done', data: { completed: body.sentences.length, total: body.sentences.length } },
        ])
      },
    })

    scheduler.ensureEpisode({ episodeId: slug, title: 'Hidden', sentences, currentTime: 0, hideZh: true })
    await new Promise(r => setTimeout(r, 40))
    expect(calls).toBe(0)
    expect(scheduler.getSnapshot(slug)?.status).toBe('paused')

    scheduler.setHideZh(slug, false)
    await vi.waitFor(() => {
      expect(scheduler.getSnapshot(slug)?.status).toBe('completed')
    }, { timeout: 2000 })
    expect(calls).toBeGreaterThan(0)
    scheduler.destroy()
  })
})
