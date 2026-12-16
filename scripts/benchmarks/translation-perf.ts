/**
 * Controlled before/after subtitle translation latency & architecture benchmark.
 * Compares:
 *   - Legacy: 48-sentence non-streaming batch (sequential, waits for entire JSON batch before emitting row 0)
 *   - New:    Predictive Streaming Engine (P0=4 streaming SSE JSONL + L1/L2/L3 cache + seek reprioritization)
 *
 * Uses realistic provider network RTT & per-sentence token generation cadence (configurable via env)
 * to measure P50/P95 Time-To-First-Sentence (TTFS), First-5-Sentences latency, seek recovery latency,
 * HTTP request count, and cache-hit reopen latency across 6m, 20m, 60m, and 120m episodes.
 */
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
const requireFromApp = createRequire(new URL('../../app/package.json', import.meta.url))
requireFromApp('fake-indexeddb/auto')
const { db } = await import('../../app/src/lib/db.ts')
const {
  hydrateEpisodeTranslations,
  resetTranslationStoreForTests,
  subscribeTranslationStore,
} = await import('../../app/src/lib/translation-store.ts')
const { TranslationScheduler } = await import('../../app/src/lib/translation-scheduler.ts')
import type { Sentence } from '../../app/src/lib/types.ts'

// Realistic scaled timing (1:10 scale in CI so the full benchmark runs in < 5s, reported in both measured ms and 1x equivalent ms)
const SCALE = 0.1
const NETWORK_RTT_MS = 220 * SCALE        // ~220ms edge + upstream handshake
const FIRST_TOKEN_MS = 380 * SCALE        // ~380ms model TTFT
const PER_SENTENCE_GEN_MS = 145 * SCALE   // ~145ms per translated sentence (~18 tokens @ ~125 tok/s)

function makeEpisodeSentences(durationMin: number): Sentence[] {
  const count = Math.round(durationMin * 14) // ~14 sentences/min (~4.3s/sentence)
  return Array.from({ length: count }, (_, i) => ({
    i,
    start: Number((i * 4.28).toFixed(2)),
    end: Number(((i + 1) * 4.28).toFixed(2)),
    en: `In minute ${Math.floor((i * 4.28) / 60)}, sentence ${i} explains an English listening concept clearly.`,
    zh: '',
  }))
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

/** Legacy model: waits for an entire 48-sentence batch to finish generating before first sentence renders. */
async function measureLegacyBatch(sentences: Sentence[], seekSentenceIdx: number) {
  const t0 = performance.now()
  const firstBatchCount = Math.min(48, sentences.length)
  // Legacy waits for full 48-sentence JSON (including extra keyword prompt overhead ~1.25x)
  await sleep(NETWORK_RTT_MS + FIRST_TOKEN_MS + firstBatchCount * PER_SENTENCE_GEN_MS * 1.25)
  const ttfs = performance.now() - t0
  const first5 = ttfs // All 48 arrive simultaneously at batch end

  // Legacy translates sequentially from index 0: to reach seekSentenceIdx, must finish all preceding 48-row batches
  const seekBatchIndex = Math.floor(seekSentenceIdx / 48)
  const concurrentBatches = Math.ceil((seekBatchIndex + 1) / 3)
  const seekWaitMs = concurrentBatches * (NETWORK_RTT_MS + FIRST_TOKEN_MS + 48 * PER_SENTENCE_GEN_MS * 1.25)
  const totalRequests = Math.ceil(sentences.length / 48)
  return { ttfs, first5, seekWaitMs, totalRequests }
}

/** New engine: true SSE streaming with P0=4 initial batch + immediate seek reprioritization + L1/L2 cache. */
async function measureStreamingEngine(slug: string, sentences: Sentence[], seekTimeSec: number) {
  await db.customEpisodes.put({
    slug,
    title: slug,
    show: 'Benchmark',
    speaker: 'Host',
    date: '2026-12-15',
    duration: sentences[sentences.length - 1]?.end ?? 0,
    cover: '',
    audioUrl: 'https://example.com/bench.mp3',
    sentences,
    keywords: [],
    addedAt: Date.now(),
    updatedAt: Date.now(),
  })

  let requestsSent = 0
  const encoder = new TextEncoder()
  const scheduler = new TranslationScheduler({
    attachBrowserEvents: false,
    persistTasks: false,
    fetchImpl: async (_input, init) => {
      requestsSent++
      const body = JSON.parse(String(init?.body ?? '{}')) as { sentences: Array<{ i: number }> }
      const ids = body.sentences.map(s => s.i)
      const signal = init?.signal as AbortSignal | undefined
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await sleep(NETWORK_RTT_MS + FIRST_TOKEN_MS)
          if (signal?.aborted) { controller.close(); return }
          controller.enqueue(encoder.encode(`event: start\ndata: ${JSON.stringify({ total: ids.length })}\n\n`))
          for (const id of ids) {
            await sleep(PER_SENTENCE_GEN_MS)
            if (signal?.aborted) { controller.close(); return }
            controller.enqueue(encoder.encode(
              `event: sentence\ndata: ${JSON.stringify({ sentenceId: id, translation: `第${id}句自然中文译文。` })}\n\n`,
            ))
          }
          controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify({ completed: ids.length, total: ids.length })}\n\n`))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    },
  })

  const t0 = performance.now()
  let ttfs = 0
  let first5 = 0
  let seekTargetId = sentences.findIndex(s => s.end > seekTimeSec)
  if (seekTargetId < 0) seekTargetId = sentences.length - 1
  let seekStartedAt = 0
  let seekReadyMs = 0

  await new Promise<void>(resolve => {
    let phase: 'initial' | 'seek' | 'done' = 'initial'
    const received = new Set<number>()
    const unsubStore = subscribeTranslationStore((epId, delta) => {
      if (epId !== slug || phase === 'done') return
      for (const id of delta.keys()) received.add(id)
      if (!ttfs && received.size >= 1) ttfs = performance.now() - t0
      if (!first5 && received.size >= Math.min(5, sentences.length)) {
        first5 = performance.now() - t0
        if (phase === 'initial') {
          phase = 'seek'
          seekStartedAt = performance.now()
          scheduler.updatePlaybackPosition(slug, seekTimeSec, 1)
        }
      }
      if (phase === 'seek' && received.has(seekTargetId)) {
        phase = 'done'
        seekReadyMs = performance.now() - seekStartedAt
        unsubStore()
        resolve()
      }
    })
    scheduler.ensureEpisode({ episodeId: slug, title: slug, sentences, currentTime: 0, hideZh: false })
  })

  const requestsForInitialAndSeek = requestsSent
  scheduler.destroy()

  // Measure reopen cache hydration (cold L1 -> L2 IndexedDB)
  resetTranslationStoreForTests()
  const reopenStart = performance.now()
  const hydrated = await hydrateEpisodeTranslations(slug, sentences)
  const reopenMs = performance.now() - reopenStart

  return {
    ttfs,
    first5,
    seekReadyMs,
    requestsForInitialAndSeek,
    reopenMs,
    cachedCount: hydrated.cacheHits,
  }
}

async function main() {
  await db.delete()
  await db.open()
  const durations = [6, 20, 60, 120]
  const legacyTtfs: number[] = []
  const newTtfs: number[] = []
  const newFirst5: number[] = []
  const newSeek: number[] = []
  const reopenTimes: number[] = []

  console.log('=== Daily Listening Subtitle Translation Benchmark (1x Real-Time Equivalent) ===')
  console.log('Duration | Sentences | Legacy TTFS | New TTFS | New First-5 | Legacy Seek | New Seek | Reopen L2 Cache')
  console.log('---------|-----------|-------------|----------|-------------|-------------|----------|----------------')

  for (const min of durations) {
    resetTranslationStoreForTests()
    const sentences = makeEpisodeSentences(min)
    const seekSec = Math.round(min * 60 * 0.65)
    const seekIdx = Math.floor(sentences.length * 0.65)

    const legacy = await measureLegacyBatch(sentences, seekIdx)
    const fresh = await measureStreamingEngine(`bench_${min}m`, sentences, seekSec)

    const lTtfs = Math.round(legacy.ttfs / SCALE)
    const nTtfs = Math.round(fresh.ttfs / SCALE)
    const nF5 = Math.round(fresh.first5 / SCALE)
    const lSeek = Math.round(legacy.seekWaitMs / SCALE)
    const nSeek = Math.round(fresh.seekReadyMs / SCALE)

    legacyTtfs.push(lTtfs)
    newTtfs.push(nTtfs)
    newFirst5.push(nF5)
    newSeek.push(nSeek)
    reopenTimes.push(Number(fresh.reopenMs.toFixed(2)))

    console.log(
      `${String(min + 'm').padEnd(8)} | ${String(sentences.length).padEnd(9)} | ` +
      `${String(lTtfs + 'ms').padEnd(11)} | ${String(nTtfs + 'ms').padEnd(8)} | ` +
      `${String(nF5 + 'ms').padEnd(11)} | ${String(lSeek + 'ms').padEnd(11)} | ` +
      `${String(nSeek + 'ms').padEnd(8)} | ${fresh.reopenMs.toFixed(1)}ms (${fresh.cachedCount} hits)`,
    )
  }

  console.log('\nSummary (1x equivalent latency):')
  console.log(`- Legacy TTFS P50 / P95: ${percentile(legacyTtfs, 50)}ms / ${percentile(legacyTtfs, 95)}ms`)
  console.log(`- New Streaming TTFS P50 / P95: ${percentile(newTtfs, 50)}ms / ${percentile(newTtfs, 95)}ms (${Math.round((1 - percentile(newTtfs, 50) / percentile(legacyTtfs, 50)) * 100)}% faster)`)
  console.log(`- New First-5 Sentences P50 / P95: ${percentile(newFirst5, 50)}ms / ${percentile(newFirst5, 95)}ms`)
  console.log(`- New Seek Jump Recovery P50 / P95: ${percentile(newSeek, 50)}ms / ${percentile(newSeek, 95)}ms`)
  console.log(`- L2 IndexedDB Reopen Hydration P50 / P95: ${percentile(reopenTimes, 50)}ms / ${percentile(reopenTimes, 95)}ms`)
  process.exit(0)
}

await main()
