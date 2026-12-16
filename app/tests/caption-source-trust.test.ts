// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { assessCaptionCoverage } from '../functions/_lib/caption-coverage'
import { fetchYoutubeEpisode } from '../functions/_lib/youtube'
import { parseRssOrAtomXml } from '../functions/_lib/cf-ai'
import { parseOfficialTranscript } from '../functions/_lib/transcript-parser'
import { onRequestGet } from '../functions/api/youtube/import'

const id = 'ZAzWPE9CItg'
const mediaDuration = 13_358
const details = { videoId: id, title: 'A long episode', lengthSeconds: String(mediaDuration) }
const root = 'https://www.youtube.com/api/timedtext?v=' + id + '&lang=en'
const track = { languageCode: 'en', baseUrl: root }
const asrTrack = { ...track, kind: 'asr', baseUrl: root + '&kind=asr' }
const cues = (endSec: number, skip = (n: number) => n < 0) => Array.from(
  { length: Math.ceil(endSec / 10) }, (_, i) => i * 10,
).filter(n => !skip(n)).map(start => ({
  start, end: start + 6, en: 'This is one sentence from the long conversation.',
}))
const trackPayload = (endSec: number) => JSON.stringify({
  events: cues(endSec).map(c => ({ tStartMs: c.start * 1000, dDurationMs: 6000, segs: [{ utf8: c.en }] })),
})
const player = (tracks: typeof track[], videoDetails = details) => ({
  videoDetails, captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
})
afterEach(() => vi.unstubAllGlobals())

it('cannot claim the last 3 hours from a 20-minute prefix, or guess completeness without duration', () => {
  const first20m = cues(1200)
  expect(assessCaptionCoverage(first20m, mediaDuration)).toMatchObject({
    state: 'partial', contiguousEndSec: 1196, lastCueSec: 1196, mediaDurationSec: mediaDuration,
  })
  expect(assessCaptionCoverage(first20m, 0).state).toBe('unverified')
})

it('does not accept complete-looking head and tail across a missing middle or an inflated cue end', () => {
  const sparse = [{ ...cues(10)[0], end: mediaDuration }, ...cues(mediaDuration).slice(-8)]
  expect(assessCaptionCoverage(sparse, mediaDuration).state).toBe('partial')
  expect(assessCaptionCoverage(cues(mediaDuration, n => n >= 1200 && n <= 1500), mediaDuration))
    .toMatchObject({ state: 'partial', contiguousEndSec: 1196 })
  expect(assessCaptionCoverage(cues(mediaDuration), mediaDuration).state).toBe('complete')
})

it('picks a full English source when the quicker source yields only 20 minutes', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('youtubei/')) return Response.json(player([track]))
    if (url.includes('/watch?')) return new Response('var ytInitialPlayerResponse=' + JSON.stringify(player([asrTrack])))
    if (url.includes('oembed') || url.includes('tlang')) return new Response(null, { status: 404 })
    if (url.includes('kind=asr')) await new Promise(resolve => setTimeout(resolve, 15))
    return new Response(trackPayload(url.includes('kind=asr') ? mediaDuration : 1200))
  })
  const payload = await fetchYoutubeEpisode(id)
  expect(payload).toMatchObject({ hasCaptions: true, captionCoverage: { state: 'complete', mediaDurationSec: mediaDuration } })
  expect(payload.transcriptPartial).toBeUndefined()
})

it('serves a verified prefix without allowing a 30-minute cache of incomplete native captions', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('youtubei/')) return Response.json(player([track]))
    if (url.includes('oembed') || url.includes('/watch?') || url.includes('tlang')) return new Response(null, { status: 429 })
    return new Response(trackPayload(1200))
  })
  const response = await onRequestGet({
    request: new Request('https://example.org/api/youtube/import?url=' + id),
    env: { ASSETS: { fetch: async () => new Response() } }, waitUntil: vi.fn(),
  })
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({
    hasCaptions: true, transcriptPartial: true, captionIssue: 'partial',
    captionCoverage: { state: 'partial', contiguousEndSec: 1196 },
  })
})

it('on repair tries the next same-episode English track when a human track is truncated', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('youtubei/')) return Response.json(player([track, asrTrack]))
    if (url.includes('oembed') || url.includes('/watch?') || url.includes('tlang')) return new Response(null, { status: 404 })
    return new Response(trackPayload(url.includes('kind=asr') ? mediaDuration : 1200))
  })
  expect((await fetchYoutubeEpisode(id)).transcriptPartial).toBe(true)
  expect((await fetchYoutubeEpisode(id, undefined, true)).captionCoverage?.state).toBe('complete')
})

it('does not convert an upstream refusal into a statement that the video has no English captions', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 429 }))
  expect(await fetchYoutubeEpisode(id)).toMatchObject({ captionIssue: 'unavailable', hasCaptions: false, sentences: [] })
})

it('uses declared English from the exact RSS item and never picks a foreign timed file over English text', () => {
  const feed = parseRssOrAtomXml(`<rss><channel><title>Podcast</title>
  <item><title>Episode 1</title><guid>one</guid><enclosure url="https://media.example.org/one.mp3" />
  <podcast:transcript url="https://static.example.org/one.zh.vtt" type="text/vtt" language="zh" />
  <podcast:transcript url="https://static.example.org/one.en.txt" type="text/plain" language="en-GB" />
  </item>
  <item><title>Episode 2</title><guid>two</guid><enclosure url="https://media.example.org/two.mp3" />
  <podcast:transcript url="https://static.example.org/two.es.vtt" type="text/vtt" language="es" />
  </item></channel></rss>`, 'https://media.example.org/feed.xml')
  expect(feed?.episodes[0].transcriptUrl).toBe('https://static.example.org/one.en.txt')
  expect(feed?.episodes[1].transcriptUrl).toBeUndefined()
})

it('rejects an error document mislabeled as a transcript and does not invent missing JSON timecodes', () => {
  expect(parseOfficialTranscript('{"error":"Not ready"}', 'application/json')).toBeNull()
  expect(parseOfficialTranscript('WEBVTT', 'text/vtt')).toBeNull()
  const format = { segments: [{ startTime: 23, endTime: 26, body: 'Hello.' }, { body: 'A missing timestamp.' }] }
  expect(parseOfficialTranscript(JSON.stringify(format), 'application/json')).toMatchObject({
    timestampsUnaligned: true,
    sentences: [{ start: 0, end: 0 }, { start: 0, end: 0 }],
  })
})
