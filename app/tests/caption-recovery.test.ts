// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { buildYoutubeEpisode, fetchYoutubeEpisode } from '../functions/_lib/youtube'
import { onRequestGet } from '../functions/api/youtube/import'
import { db } from '../src/lib/db'
import { deleteCustomEpisode, importRemoteEpisode, importYoutubeEpisode, refreshYoutubeEpisodeCaptions, saveCustomEpisodeTranscript } from '../src/lib/podcasts'
import { TranslationScheduler, selectNextTranslationBatch, translationScheduler } from '../src/lib/translation-scheduler'
import { computeSourceRevision, resetTranslationStoreForTests, saveSentenceTranslations } from '../src/lib/translation-store'

// These tests cover the in-app fallback used when the background engine is unreachable.
vi.mock('../src/lib/engine-client', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/engine-client')>(),
  registerWithEngine: vi.fn(async () => false),
  forgetEngineEpisode: vi.fn(),
}))


const videoId = 'arj7oStGLkU'
const root = 'https://www.youtube.com/api/timedtext?v=' + videoId
const english = { languageCode: 'en', baseUrl: root + '&lang=en' }
const videoDetails = { title: 'Test', author: 'Demo', lengthSeconds: '90' }
const transcript = '<timedtext><body><p t="1200" d="2200"><s>Hello</s><s> there!</s></p></body></timedtext>'
const sentences = Array.from({ length: 100 }, (_, i) => ({ i, start: 5 * i, end: 5 * (i + 1), en: 'A line ' + i, zh: '' }))
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetTranslationStoreForTests()
  await db.customEpisodes.clear()
  await db.subtitleTranslations.clear()
})

it('uses a regional English ASR track when the preferred human track is empty, including native srv3 fallback', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const q = new URL(url).searchParams
    return new Response(q.get('lang') === 'en-GB' && !q.has('fmt') ? transcript : '')
  })
  const result = await buildYoutubeEpisode(videoId, { videoDetails, playerCaptionsTracklistRenderer: { captionTracks: [
    english, { languageCode: 'en-GB', kind: 'asr', baseUrl: root + '&lang=en-GB' },
  ] } })
  expect(result.sentences).toEqual([{ i: 0, start: 1.2, end: 3.4, en: 'Hello there!', zh: '' }])
})

it('does not label the only non-English track as English or cache this as a successful transcript', async () => {
  const player = { videoDetails, captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { languageCode: 'es', baseUrl: root + '&lang=es' },
  ] } } }
  const fetcher = vi.fn(async (url: string) => url.includes('youtubei/') ? Response.json(player) : new Response(''))
  vi.stubGlobal('fetch', fetcher)
  const response = await onRequestGet({
    request: new Request('https://example.org/api/youtube/import?url=' + videoId),
    env: { ASSETS: { fetch: async () => new Response() } }, waitUntil: vi.fn(),
  })
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({ hasCaptions: false, captionIssue: 'no_english', sentences: [] })
  expect(fetcher.mock.calls.some(([url]) => url.includes('timedtext'))).toBe(false)
})

it('races real subtitle data instead of one invalid track list, with no dependence on a translated track', async () => {
  const player = { videoDetails, captions: { playerCaptionsTracklistRenderer: { captionTracks: [english] } } }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('youtubei/')) return Response.json({ ...player, playerCaptionsTracklistRenderer: undefined,
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ ...english, baseUrl: root + '&stale=1' }] } } })
    if (url.includes('watch?')) return new Response('var ytInitialPlayerResponse=' + JSON.stringify(player))
    if (url.includes('stale') || url.includes('oembed')) return new Response('')
    if (url.includes('tlang')) return new Response(null, { status: 429 })
    return new Response('WEBVTT\n\n00:03.000 --> 00:05.200\nVisible line.')
  })
  const data = await fetchYoutubeEpisode(videoId)
  expect(data.sentences[0]).toMatchObject({ start: 3, end: 5.2, en: 'Visible line.', zh: '' })
})

it('keeps known English available if the translated track hangs', async () => {
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (!url.includes('tlang')) return Promise.resolve(new Response(transcript))
    return new Promise<Response>((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
  })
  const result = await buildYoutubeEpisode(videoId, { videoDetails, playerCaptionsTracklistRenderer: { captionTracks: [english] } })
  expect(result.sentences[0].en).toBe('Hello there!')
}, 2000)

it('never reinserts an episode removed while caption refresh was pending', async () => {
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  const video = { videoId, title: 'Demo', author: '', duration: 90, cover: '', sourceUrl: '', audioUrl: '', sentences: [], hasCaptions: false }
  const ep = await importYoutubeEpisode(video)
  vi.stubGlobal('fetch', async () => {
    await deleteCustomEpisode(ep.slug)
    return Response.json({ ...video, sentences, hasCaptions: true })
  })
  await expect(refreshYoutubeEpisodeCaptions(ep.slug)).rejects.toThrow('已移除')
  expect(await db.customEpisodes.count()).toBe(0)
})

it('translates the exact active cue at a shared boundary and detects edits outside earlier samples', () => {
  const pick = selectNextTranslationBatch({
    sentences, currentTime: 205, translatedIds: new Set(), inFlightIds: new Set(), failedIds: new Set(),
    playbackRate: 1, avgMsPerSentence: 20, rateLimited: false, isFirstBatch: false,
  })
  expect(pick?.sentences[0].i).toBe(41)
  expect(computeSourceRevision(sentences)).not.toBe(computeSourceRevision(sentences.map(s => s.i === 41 ? { ...s, en: 'Changed.' } : s)))
})

it('preempts one stale lane on a distant seek, without restarting work at every normal transition', async () => {
  // Leave IndexedDB scheduling real while making exact queue deadlines deterministic.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const batches: number[][] = []
  const starts: number[] = []
  const aborted: number[][] = []
  const scheduler = new TranslationScheduler({ persistTasks: false, fetchImpl: async (_url, init) => {
    // Simulate synchronous preparation time before the first transport start.
    if (!batches.length) vi.setSystemTime(Date.now() + 6)
    const ids = JSON.parse(String(init?.body)).sentences.map((s: { i: number }) => s.i) as number[]
    starts.push(Date.now())
    batches.push(ids)
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => {
      aborted.push(ids)
      reject(new Error('aborted'))
    }))
  } })
  try {
    scheduler.ensureEpisode({ episodeId: 'seek', title: '', sentences })
    // The first request starts after asynchronous IndexedDB hydration.
    await vi.waitFor(() => expect(batches).toHaveLength(1), { interval: 1 })
    const start = starts[0]
    expect(batches[0]).toEqual([0, 1, 2, 3])

    await vi.advanceTimersByTimeAsync(start + 349 - Date.now())
    expect(batches).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(batches).toHaveLength(2)
    expect(starts[1]).toBe(start + 350)

    await vi.advanceTimersByTimeAsync(649)
    expect(batches).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(batches).toHaveLength(3)
    expect(starts[2]).toBe(start + 1000)
    expect(batches.flat().length).toBeGreaterThan(11)

    scheduler.updatePlaybackPosition('seek', 10)
    expect(batches).toHaveLength(3)
    expect(aborted).toHaveLength(0)
    scheduler.updatePlaybackPosition('seek', 350)
    expect(aborted).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(349)
    expect(batches).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(batches[3]?.[0]).toBe(70)
    expect(starts[3]).toBe(start + 1350)
  } finally {
    scheduler.destroy()
    vi.useRealTimers()
  }
})

it('does not deserialize the full stored audio episode when each translated line arrives', async () => {
  const spy = vi.spyOn(db.customEpisodes, 'get')
  await saveSentenceTranslations('episode', [{ sentenceId: 0, en: 'Hello.', translation: '你好。', provider: 'test', model: 'test', promptVersion: 'test' }])
  expect(spy).not.toHaveBeenCalled()
})

it('starts translation at the saved listening position when new subtitles are committed', async () => {
  const slug = 'yt_' + videoId
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  vi.stubGlobal('localStorage', {
    getItem(key: string) {
      if (key === 'dtl.progress') return JSON.stringify({ [slug]: { pos: 205, duration: 500, updatedAt: 1 } })
      if (key === 'dtl.settings') return JSON.stringify({ rate: 1.5, hideZh: false })
      return null
    },
  })
  const ensure = vi.spyOn(translationScheduler, 'ensureEpisode').mockImplementation(() => ({} as never))
  await importYoutubeEpisode({
    videoId, title: 'Saved position', author: '', duration: 500,
    cover: '', sourceUrl: '', audioUrl: '', sentences, hasCaptions: true,
  })
  await vi.waitFor(() => expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ episodeId: slug, currentTime: 205, playbackRate: 1.5 })))
})

it('keeps a pending visible-line translation across progressive ASR appends, aborting only when early text changes', async () => {
  const batches: { ids: number[]; signal: AbortSignal | null | undefined; complete: (response: Response) => void }[] = []
  const scheduler = new TranslationScheduler({ persistTasks: false, fetchImpl: async (_url, init) =>
    new Promise<Response>(complete => {
      const ids = JSON.parse(String(init?.body)).sentences.map((row: { i: number }) => row.i) as number[]
      batches.push({ ids, signal: init?.signal, complete })
    }),
  })
  try {
    const episodeId = 'progressive-asr'
    const prefix = [{ i: 0, start: 54, end: 63, en: 'Start with one sentence.', zh: '' }]
    const more = [...prefix, { i: 1, start: 63, end: 71, en: 'Continue with another.', zh: '' }]
    const input = { episodeId, title: 'Early subtitle test', currentTime: 54 }
    scheduler.ensureEpisode({ ...input, sentences: prefix })
    await vi.waitFor(() => expect(batches).toHaveLength(1))
    scheduler.ensureEpisode({ ...input, sentences: more })
    expect(batches[0].signal?.aborted).toBe(false)
    expect(scheduler.getSnapshot(episodeId)?.total).toBe(2)
    batches[0].complete(Response.json({ sentences: [
      { i: 0, zh: '从一句话开始。' }, { i: 1, zh: '不要接收此批次未请求的行。' },
    ] }))
    await vi.waitFor(() => expect(scheduler.getSnapshot(episodeId)?.completed).toBe(1))
    await vi.waitFor(() => expect(batches).toHaveLength(2))
    expect(batches[1].ids).toEqual([1])
    scheduler.ensureEpisode({ ...input, sentences: [more[0], { ...more[1], en: 'The provider corrected an earlier line.' }] })
    expect(batches[1].signal?.aborted).toBe(true)
  } finally {
    scheduler.destroy()
    for (const batch of batches) batch.complete(Response.json({ sentences: [] }))
  }
})

it('protects timed 20-minute ASR and its resume cursor from partial or untimed publisher replacements', async () => {
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  vi.spyOn(translationScheduler, 'ensureEpisode').mockImplementation(() => ({} as never))
  const ep = await importRemoteEpisode({ title: 'Interview', show: 'Podcast', audioUrl: 'https://audio.example/episode.mp3', duration: 7200 })
  const opening = { i: 0, start: 0, end: 4, en: 'Opening words.', zh: '开头。' }
  const ending = { i: 1, start: 1195, end: 1200, en: 'Keep this subtitle and continue here.', zh: '从这里继续。' }
  const cursor = { byteOffset: 9_600_000, timeOffset: 1200, sourceSize: 57_600_000 }
  await saveCustomEpisodeTranscript(ep.slug, [opening, ending], [], true, {
    captionSource: 'asr', asrCoveredSec: 1200, asrRemoteCursor: cursor, timestampsUnaligned: false,
  })
  for (const unaligned of [false, true]) {
    const result = await saveCustomEpisodeTranscript(ep.slug, [{ ...opening, en: 'Publisher opening.' }], [], !unaligned, {
      captionSource: 'rss', asrCoveredSec: unaligned ? 0 : 4, asrRemoteCursor: null, timestampsUnaligned: unaligned,
    })
    expect(result).toMatchObject({
      sentences: [opening, ending], captionSource: 'asr', asrRemoteCursor: cursor, asrCoveredSec: 1200, timestampsUnaligned: false,
    })
  }
  const full = [
    { ...opening, en: 'Publisher opening.' },
    { ...ending, start: 7195, end: 7200, en: 'Publisher ending.' },
  ]
  expect(await saveCustomEpisodeTranscript(ep.slug, full, [], false, {
    captionSource: 'rss', asrCoveredSec: 7200, asrRemoteCursor: null, timestampsUnaligned: false,
  })).toMatchObject({ sentences: full, captionSource: 'rss', asrCoveredSec: 7200, asrRemoteCursor: undefined, timestampsUnaligned: false })
})
