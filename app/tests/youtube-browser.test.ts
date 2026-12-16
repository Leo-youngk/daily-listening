// @vitest-environment node
import fc from 'fast-check'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ limits: vi.fn(), launch: vi.fn() }))
vi.mock('@cloudflare/puppeteer', () => ({ default: state }))
import { fetchBrowserYoutubeEpisode } from '../functions/_lib/youtube-browser'
import { onRequestGet } from '../functions/api/youtube/import'

const title = 'A full interview'
const partial = 'Search transcript\n0:00\n0 seconds\nHello.\n0:09\n9 seconds\nAnother sentence.'
const full = 'Search transcript\n0:00\n0 seconds\nHello.\n54:18\n54 minutes, 18 seconds\nOrder today.\nA full interview\nA channel\n6M subscribers'

function makeBrowser(body: string, extra: Record<string, unknown> = {}, laterBody = body) {
  const snapshot = (body: string) => JSON.stringify({ title, author: 'A channel', duration: 3262, body, ...extra })
  const page = {
    setRequestInterception: vi.fn(), on: vi.fn(), goto: vi.fn(), waitForFunction: vi.fn(),
    evaluate: vi.fn().mockResolvedValue(snapshot(laterBody))
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(snapshot(body)),
  }
  const browser = { newPage: vi.fn(async () => page), close: vi.fn(async () => {}) }
  state.launch.mockResolvedValue(browser)
  return { browser, page }
}
async function withTimers<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync()
  return promise
}
beforeEach(() => {
  vi.useFakeTimers()
  state.limits.mockResolvedValue({ allowedBrowserAcquisitions: 1 })
  state.launch.mockReset()
})
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); vi.unstubAllGlobals() })

it('chooses the complete visible body over a truncated row list and excludes footer metadata', async () => {
  const { browser, page } = makeBrowser(full, { rows: [['0:00', 'Hello.'], ['0:09', 'Visible subset.']] })
  const result = await fetchBrowserYoutubeEpisode('-d1dvrj_fMk', { fetch })
  expect(page.goto.mock.calls[0][0]).toBe('https://www.youtube.com/watch?v=-d1dvrj_fMk&hl=en')
  expect(result.sentences.at(-1)).toMatchObject({ start: 3258, end: 3262, en: 'Order today.' })
  expect(result.transcriptPartial).toBeUndefined()
  expect(browser.close).toHaveBeenCalledTimes(1)
})

it.each([
  {
    id: 'QFNyiilF2sw', duration: 3287, time: '54:41', start: 3281,
    playerTitle: 'If You Think You Lost the Love of Your Life, Watch This | Matthew Hussey',
    rendered: "Always Wondering If There's Someone Better? Why Your 7 Out of 10 Can Beat a 9",
    owner: 'Jay Shetty Podcast', missingOwner: false, subscribers: '6.31M', spoken: 'Please subscribe to the channel — fantastic conversations.',
  },
  {
    id: '69lmLakvDdE', duration: 13201, time: '3:39:37', start: 13177,
    playerTitle: 'Threat of Superintelligent AI and the Future of Human Civilization | Lex Fridman Podcast #506',
    rendered: 'Threat of Superintelligent AI and the Future of Human Civilization | Lex Fridman Podcast #506',
    owner: 'Lex Fridman', missingOwner: true, subscribers: '5.08M', spoken: 'Thank you for listening. I hope to see you next time.',
  },
])('excludes the rendered footer on $id even when search, player and page metadata disagree', async item => {
  const footer = [item.rendered, item.owner, item.subscribers + ' subscribers']
  const prefix = 'Search transcript\n0:00\nOpening.\n' + item.time + '\n' + item.spoken
  // A split body and a flattened panel are independent fallbacks.
  for (const flat of [false, true]) {
    const text = prefix + (flat ? ' ' : '\n') + footer.join(flat ? ' ' : '\n')
    makeBrowser(flat ? '' : text, {
      panelText: flat ? text : '', title: item.playerTitle, duration: item.duration,
      author: item.missingOwner ? '' : item.owner, renderedTitle: flat ? item.rendered : '',
    })
    const result = await withTimers(fetchBrowserYoutubeEpisode(item.id, { fetch }))
    expect(result.sentences.at(-1)).toMatchObject({ en: item.spoken, start: item.start, end: item.duration })
    expect(result.transcriptPartial).toBeUndefined()
  }
})
it('keeps spoken channel mentions, subscribe requests and numbers that are not a terminal UI footer', async () => {
  const spoken = 'A full interview A channel made a video. Please subscribe; we now have 6.31M subscribers.'
  makeBrowser('Search transcript\n0:00\nHello.\n54:18\n' + spoken)
  const result = await withTimers(fetchBrowserYoutubeEpisode('-d1dvrj_fMk', { fetch }))
  expect(result.sentences.at(-1)?.en).toBe(spoken)
})
it('resamples an early partial snapshot within the same browser, then returns the complete transcript', async () => {
  const { browser, page } = makeBrowser(partial, {}, full)
  const result = await withTimers(fetchBrowserYoutubeEpisode('-d1dvrj_fMk', { fetch }))
  expect(result.transcriptPartial).toBeUndefined()
  expect(result.sentences.at(-1)?.en).toBe('Order today.')
  expect(page.evaluate).toHaveBeenCalledTimes(4)
  expect(browser.close).toHaveBeenCalledTimes(1)
})
it('returns useful partial cues without extending the last cue through the episode', async () => {
  const { browser } = makeBrowser(partial)
  const result = await withTimers(fetchBrowserYoutubeEpisode('-d1dvrj_fMk', { fetch }))
  expect(result).toMatchObject({ hasCaptions: true, transcriptPartial: true, captionIssue: 'partial', duration: 3262, captionSource: 'panel' })
  expect(result.sentences.at(-1)).toMatchObject({ start: 9, end: 15, en: 'Another sentence.' })
  expect(browser.close).toHaveBeenCalledTimes(1)
})
it('never caches partial API results as a complete transcript', async () => {
  makeBrowser(partial)
  const match = vi.fn(async () => undefined)
  const put = vi.fn(async () => {})
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })))
  const result = await withTimers(onRequestGet({
    request: new Request('https://example.com/api/youtube/import?url=-d1dvrj_fMk'),
    env: { BROWSER: { fetch }, CACHE: { match, put }, ASSETS: { fetch } }, waitUntil: vi.fn(),
  }))
  expect(result.headers.get('cache-control')).toBe('no-store')
  expect((await result.json()).sentences.length).toBe(2)
  expect(put).not.toHaveBeenCalled()
})
it('avoids acquiring a browser when the account is temporarily rate limited', async () => {
  state.limits.mockResolvedValue({ allowedBrowserAcquisitions: 0 })
  await expect(fetchBrowserYoutubeEpisode('-d1dvrj_fMk', { fetch })).rejects.toThrow('繁忙')
  expect(state.launch).not.toHaveBeenCalled()
})
it('P42 browser fallback always releases its browser for full and partial transcript panels', async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 50 }), async (full, gap) => {
    const seconds = full ? 3262 - gap : gap
    const { browser } = makeBrowser(`Search transcript\n0:00\n0 seconds\nHello.\n${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}\n${seconds} seconds\nLast line.\nA full interview\nA channel`)
    const result = await withTimers(fetchBrowserYoutubeEpisode('-d1dvrj_fMk', { fetch }))
    expect(result.sentences.at(-1)?.en).toBe('Last line.')
    expect(Boolean(result.transcriptPartial)).toBe(!full)
    expect(browser.close).toHaveBeenCalledTimes(1)
  }), { numRuns: 40 })
})
