import fc from 'fast-check'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PodcastImportSheet from '../src/components/PodcastImportSheet'

const state = vi.hoisted(() => ({ youtube: vi.fn(), videoSearch: vi.fn(), feed: vi.fn(), search: vi.fn(), importRemote: vi.fn(), importVideo: vi.fn() }))
vi.mock('../src/lib/podcasts', async original => ({
  ...await original<typeof import('../src/lib/podcasts')>(),
  fetchYoutubeVideo: state.youtube, fetchPodcastFeed: state.feed, searchPodcasts: state.search,
  searchYoutubeVideos: state.videoSearch, importRemoteEpisode: state.importRemote, importYoutubeEpisode: state.importVideo,
}))
vi.mock('../src/components/ui/sheet', () => ({
  Sheet: ({ children }: { children: React.ReactNode }) => children,
  SheetContent: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
  SheetTitle: ({ children }: { children: React.ReactNode }) => createElement('h1', null, children),
}))
let root: Root, host: HTMLDivElement
const video = { videoId: '-d1dvrj_fMk', title: 'Pasted video', author: 'Test', duration: 30, cover: '', audioUrl: '', sourceUrl: 'https://youtu.be/-d1dvrj_fMk', hasCaptions: true, sentences: [] }
async function mount() {
  root = createRoot(host)
  await act(async () => root.render(createElement(PodcastImportSheet, { open: true, onClose() {} })))
}
async function paste(url: string) {
  const input = host.querySelector<HTMLInputElement>('[aria-label="搜索播客节目"]')!
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => url } })
  await act(async () => input.dispatchEvent(event))
}
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div'); document.body.append(host)
  Object.values(state).forEach(mock => mock.mockReset())
  await mount()
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals() })

it('pasted YouTube URLs switch source without aborting the newly started caption request', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('https://youtu.be/-d1dvrj_fMk?si=share', 'https://www.youtube.com/watch?v=-d1dvrj_fMk', 'https://m.youtube.com/shorts/-d1dvrj_fMk'), async url => {
    await act(async () => root.unmount()); await mount()
    let resolve!: () => void
    let signal: AbortSignal | undefined
    state.youtube.mockImplementation((_url: string, requestSignal: AbortSignal) => {
      signal = requestSignal
      return new Promise(done => { resolve = () => done(video) })
    })
    await paste(url)
    expect(signal?.aborted).toBe(false)
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('YouTube')
    await act(async () => resolve())
    expect(host.textContent).toContain('Pasted video')
    expect(state.search).not.toHaveBeenCalled()
  }), { numRuns: 15 })
})

it('pasted RSS links open their episodes directly rather than searching for the URL', async () => {
  state.feed.mockResolvedValue({ show: { title: 'Pasted RSS', author: '', artwork: '', feedUrl: 'https://feed.example/rss' }, episodes: [] })
  await paste('https://feed.example/rss')
  expect(state.feed).toHaveBeenCalledWith('https://feed.example/rss', expect.any(AbortSignal))
  expect(state.search).not.toHaveBeenCalled()
  expect(host.textContent).toContain('Pasted RSS')
})

it('a pasted video offers a show-directory search, not an automatic identity match or import', async () => {
  state.youtube.mockResolvedValue(video)
  state.search.mockResolvedValue([{
    id: '1', title: 'Test audio show', author: 'Similar publisher', feedUrl: 'https://feed.example/rss',
    artwork: '', genre: '', episodeCount: 1, sourceUrl: '',
  }])
  state.feed.mockResolvedValue({
    show: { title: 'Test audio show', author: 'Similar publisher', artwork: '', feedUrl: 'https://feed.example/rss' },
    episodes: [{ id: 'other', title: 'Pasted video', date: '2026-12-25', duration: 29, audioUrl: 'https://media.example/other.mp3', cover: '', description: '' }],
  })
  await paste(video.sourceUrl)
  const findAudio = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '查找发布方播客音频')!
  await act(async () => findAudio.click())
  expect(state.search).toHaveBeenCalledWith(video.author, expect.any(AbortSignal))
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('播客搜索')
  expect(host.textContent).toContain('尚未确认是同一节目或同一音轨')
  expect(state.feed).not.toHaveBeenCalled()
  expect(state.importRemote).not.toHaveBeenCalled()
  expect(state.importVideo).not.toHaveBeenCalled()

  const candidate = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Test audio show'))!
  await act(async () => candidate.click())
  expect(state.feed).toHaveBeenCalledWith('https://feed.example/rss', expect.any(AbortSignal))
  expect(host.textContent).toContain('尚未确认是同一节目或同一音轨')
  expect(host.querySelector('[aria-label="导入并听 Pasted video"]')).not.toBeNull()
  expect(state.importRemote).not.toHaveBeenCalled()
  expect(state.importVideo).not.toHaveBeenCalled()

  const back = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '返回原视频结果')!
  await act(async () => back.click())
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('YouTube')
  expect(host.textContent).not.toContain('尚未确认是同一节目或同一音轨')
  expect(state.youtube).toHaveBeenCalledTimes(1)
})

it('video-search result fallback treats channel text as a literal query, never an automatic feed URL', async () => {
  const result = { ...video, author: 'https://untrusted.example/channel', url: video.sourceUrl }
  state.videoSearch.mockResolvedValue([result])
  state.search.mockResolvedValue([])
  const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(b => b.textContent === 'YouTube')!
  await act(async () => tab.click())
  const input = host.querySelector<HTMLInputElement>('[aria-label="搜索 YouTube 视频"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Pasted video')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查找播客音频 Pasted video"]')!.click())
  expect(state.search).toHaveBeenCalledWith(result.author, expect.any(AbortSignal))
  expect(state.feed).not.toHaveBeenCalled()
  expect(state.importRemote).not.toHaveBeenCalled()
  expect(state.importVideo).not.toHaveBeenCalled()
})

it('an already-imported video can open the same publisher directory without importing or claiming a match', async () => {
  const onClose = vi.fn()
  state.search.mockResolvedValue([])
  await act(async () => root.render(createElement(PodcastImportSheet, {
    open: true, onClose, initialPublisherCandidate: { title: 'Existing video', author: 'https://untrusted.example/channel' },
  })))
  expect(state.search).toHaveBeenCalledWith('https://untrusted.example/channel', expect.any(AbortSignal))
  expect(host.textContent).toContain('Existing video')
  expect(host.textContent).toContain('尚未确认是同一节目或同一音轨')
  expect(state.importVideo).not.toHaveBeenCalled()
  expect(state.importRemote).not.toHaveBeenCalled()
  expect(state.feed).not.toHaveBeenCalled()
  const back = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '返回播放')!
  await act(async () => back.click())
  expect(onClose).toHaveBeenCalledOnce()
})
