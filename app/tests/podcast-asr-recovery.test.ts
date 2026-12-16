// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { onRequestPost } from '../functions/api/ai/transcribe-podcast'
import { completeMp3Frames } from '../functions/_lib/mp3-frames'
import { transcribePodcastEpisode } from '../src/lib/ai'
import { findPublishedEpisodeTranscript } from '../src/lib/podcasts'
import type { CustomEpisodeRecord } from '../src/lib/db'

const host = 'https://daily.example'
const audio = 'https://cdn.example/episode.mp3'
const assets = { fetch: async () => new Response('', { status: 404 }) }
const frameSize = 417
const mp3 = new Uint8Array(640 * 1024)
for (let i = 0; i + 3 < mp3.length; i += frameSize) mp3.set([0xff, 0xfb, 0x90, 0x00], i)
const frames = completeMp3Frames(mp3)!
const cursor = { byteOffset: frames.end, timeOffset: frames.seconds, sourceSize: 4_000_000, etag: '"stable"' }
const opening = { i: 0, start: 1, end: 4, en: 'Opening words.', zh: '' }
const request = (payload: Record<string, unknown>) => new Request(host + '/api/ai/transcribe-podcast', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('takes one small frame-aligned MP3 block and surfaces real WebVTT times plus an independent resume cursor', async () => {
  const mockedFetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(mp3.slice(), { status: 206, headers: {
    'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 0-655359/4000000', ETag: '"stable"',
  } }))
  vi.stubGlobal('fetch', mockedFetch)
  const model = vi.fn(async () => ({
    vtt: 'WEBVTT\n\n00:01.000 --> 00:04.000\nOpening words.\n',
  }))
  const result = await onRequestPost({
    request: request({ audioUrl: audio, skipTranslation: true }), env: { AI: { run: model }, ASSETS: assets }, waitUntil: vi.fn(),
  })
  expect(mockedFetch.mock.calls[0][1].headers).toMatchObject({ Range: 'bytes=0-655359' })
  expect(result.status).toBe(200)
  const body = await result.json()
  expect(body).toMatchObject({
    sentences: [opening], source: 'asr', partialClip: true, timestampsUnaligned: false,
    remoteCursor: cursor, coveredSec: cursor.timeOffset,
  })
  expect(cursor.byteOffset % frameSize).toBe(0)
  expect(cursor.byteOffset).toBeLessThan(mp3.length)
  expect(cursor.timeOffset).toBeGreaterThan(body.sentences[0].end + 30)
  expect(model).toHaveBeenCalledTimes(1)
})

it('advances the timed resume cursor through a silent valid MP3 block', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(mp3.slice(), { status: 206, headers: {
    'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 0-655359/4000000', ETag: '"stable"',
  } })))
  const result = await onRequestPost({
    request: request({ audioUrl: audio, skipTranslation: true }), env: { AI: { run: async () => ({ text: '', segments: [] }) }, ASSETS: assets }, waitUntil: vi.fn(),
  })
  expect(result.status).toBe(200)
  expect(await result.json()).toMatchObject({ sentences: [], timestampsUnaligned: false, partialClip: true, remoteCursor: cursor })
})

it('rejects a different ad-inserted media variant before asking Whisper', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(mp3.slice(), { status: 206, headers: {
    'Content-Type': 'audio/mpeg',
    'Content-Range': `bytes ${cursor.byteOffset}-${cursor.byteOffset + mp3.length - 1}/4300000`,
    ETag: '"changed"',
  } })))
  const model = vi.fn()
  const result = await onRequestPost({
    request: request({ audioUrl: audio, skipTranslation: true, byteOffset: cursor.byteOffset, timeOffset: cursor.timeOffset,
      sourceSize: cursor.sourceSize, audioEtag: cursor.etag }),
    env: { AI: { run: model }, ASSETS: assets }, waitUntil: vi.fn(),
  })
  expect(result.status).toBe(409)
  expect(model).not.toHaveBeenCalled()
})

it('returns a bounded timeout instead of waiting indefinitely for Workers ASR', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const model = vi.fn(() => new Promise(() => {}))
  const pending = onRequestPost({
    request: request({ audioBase64: btoa('x'.repeat(2048)), skipTranslation: true }),
    env: { AI: { run: model }, ASSETS: assets }, waitUntil: vi.fn(),
  })
  await vi.advanceTimersByTimeAsync(20_001)
  const res = await pending
  expect(model).toHaveBeenCalledTimes(1)
  expect(res.status).toBe(504)
  expect(await res.json()).toMatchObject({ error: expect.stringContaining('英文识别暂时超时') })
})

it('does not request audio or use AI when published captions are missing or transiently unavailable', async () => {
  const fetcher = vi.fn(async () => new Response('', { status: 503 }))
  vi.stubGlobal('fetch', fetcher)
  const model = vi.fn()
  const make = (transcriptUrl?: string) => onRequestPost({
    request: request({ audioUrl: audio, transcriptUrl, officialOnly: true, skipTranslation: true }),
    env: { AI: { run: model }, ASSETS: assets }, waitUntil: vi.fn(),
  })
  expect((await (await make()).json()).code).toBe('publisher_missing')
  expect(fetcher).not.toHaveBeenCalled()
  expect((await (await make('https://cdn.example/subs.vtt')).json()).code).toBe('publisher_unavailable')
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(model).not.toHaveBeenCalled()
})

it('does not match a publisher subtitle by title when the audio enclosure differs', async () => {
  const episode = { audioUrl: audio, title: 'Circle of Friends', feedUrl: 'https://cdn.example/feed' } as CustomEpisodeRecord
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ episodes: [
    { audioUrl: 'https://cdn.example/mirror.mp3', title: episode.title, transcriptUrl: 'https://cdn.example/mirror.vtt' },
  ] })).mockResolvedValueOnce(Response.json({ episodes: [
    { audioUrl: audio, title: episode.title, transcriptUrl: 'https://cdn.example/official.vtt' },
  ] }))
  vi.stubGlobal('fetch', fetcher)
  const signal = new AbortController().signal
  expect(await findPublishedEpisodeTranscript(episode, signal)).toBeUndefined()
  expect(await findPublishedEpisodeTranscript(episode, signal)).toBe('https://cdn.example/official.vtt')
})

it('persists partial result before a later error and resumes from the exact pair rather than repeating the start', async () => {
  const partial = { source: 'asr', sentences: [opening], partialClip: true, coveredSec: cursor.timeOffset, remoteCursor: cursor }
  const requests: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    if (requests.length === 1) return Response.json(partial)
    if (requests.length === 2) return Response.json({ error: 'Network stopped' }, { status: 504 })
    return Response.json({ source: 'asr', partialClip: false, coveredSec: cursor.timeOffset + 10, sentences: [
      { i: 0, start: cursor.timeOffset + 3, end: cursor.timeOffset + 6, en: 'Later words.', zh: '' },
    ] })
  }))
  const progress = vi.fn()
  await expect(transcribePodcastEpisode({ title: 'Episode', audioUrl: audio }, undefined, progress)).rejects.toThrow('Network stopped')
  expect(progress).toHaveBeenCalledWith(expect.objectContaining(partial))
  expect(requests[0]).toMatchObject({ byteOffset: 0, timeOffset: 0, skipTranslation: true })
  const resumed = await transcribePodcastEpisode({ title: 'Episode', audioUrl: audio, existingSentences: [opening], remoteCursor: cursor })
  expect(requests[1]).toMatchObject({ byteOffset: cursor.byteOffset, timeOffset: cursor.timeOffset, sourceSize: cursor.sourceSize, audioEtag: cursor.etag })
  expect(requests[2]).toEqual(requests[1])
  expect(resumed.sentences.map(line => line.en)).toEqual(['Opening words.', 'Later words.'])
  expect(resumed.partialClip).toBe(false)
})

it('does not send another block after moving away during a partial-progress save', async () => {
  const controller = new AbortController()
  const fetcher = vi.fn(async () => Response.json({
    source: 'asr', sentences: [opening], partialClip: true, coveredSec: cursor.timeOffset, remoteCursor: cursor,
  }))
  vi.stubGlobal('fetch', fetcher)
  await expect(transcribePodcastEpisode({ title: 'Episode', audioUrl: audio }, controller.signal, () => controller.abort()))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})
