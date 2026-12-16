// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { parsePublisherTranscript, transcriptUrlFromDescription } from '../functions/_lib/publisher-transcript'
import { fetchYoutubeEpisode } from '../functions/_lib/youtube'

const id = 'abcdefghijk'
const link = 'https://lexfridman.com/a-real-interview-transcript'
const row = (n: number, text: string) => `<div class="ts-segment">
  <span class="ts-timestamp"><a href="https://youtube.com/watch?v=${id}&#038;t=${n}">Time</a></span>
  <span class="ts-text">${text}</span>
</div>`
const page = row(0, 'Hello.') + row(0, 'Welcome.') + row(60, 'One minute later &amp; still talking.') + row(13021, 'Last word.')
afterEach(() => vi.unstubAllGlobals())

it('merges same-second publisher snippets, keeps exact timestamps, and rejects mismatched or truncated pages', () => {
  expect(parsePublisherTranscript(page, id, 13030)).toEqual([
    { i: 0, start: 0, end: 60, en: 'Hello. Welcome.', zh: '' },
    { i: 1, start: 60, end: 13021, en: 'One minute later & still talking.', zh: '' },
    { i: 2, start: 13021, end: 13030, en: 'Last word.', zh: '' },
  ])
  expect(parsePublisherTranscript(page, 'abcdefghijl', 13030)).toEqual([])
  expect(parsePublisherTranscript(page, id, 14900)).toEqual([])
  expect(parsePublisherTranscript(page + row(300, 'Out of order'), id, 13030)).toEqual([])
})

it('only requests the exact public publisher transcript target, never arbitrary links embedded in a description', () => {
  expect(transcriptUrlFromDescription('Transcript:\n' + link + '\nOther resources...')).toBe(link + '/')
  for (const bad of [link + '/extra', link + '?redirect=test', 'https://elsewhere.com/' + link, link.replace('.com', '.com.example.org')]) {
    expect(transcriptUrlFromDescription(bad)).toBeNull()
  }
})

it('uses one official transcript fetch when both metadata sources describe it and native tracks are unavailable', async () => {
  const data = { videoDetails: { lengthSeconds: '13030', title: 'Interview', shortDescription: link } }
  const fetcher = vi.fn(async (url: string) => {
    if (url === link + '/') return new Response(page)
    if (url.includes('/watch?')) return new Response('var ytInitialPlayerResponse = ' + JSON.stringify(data))
    if (url.includes('/youtubei/')) return Response.json(data)
    return Response.json({ title: 'Interview' })
  })
  vi.stubGlobal('fetch', fetcher)
  const episode = await fetchYoutubeEpisode(id)
  expect(episode.captionSource).toBe('publisher')
  expect(episode.sentences).toHaveLength(3)
  expect(fetcher.mock.calls.filter(([url]) => url === link + '/')).toHaveLength(1)
})
