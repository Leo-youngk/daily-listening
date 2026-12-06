import fc from 'fast-check'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PodcastImportSheet from '../src/components/PodcastImportSheet'

const state = vi.hoisted(() => ({ youtube: vi.fn(), feed: vi.fn(), search: vi.fn() }))
vi.mock('../src/lib/podcasts', async original => ({
  ...await original<typeof import('../src/lib/podcasts')>(),
  fetchYoutubeVideo: state.youtube, fetchPodcastFeed: state.feed, searchPodcasts: state.search,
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
  state.youtube.mockReset(); state.feed.mockReset(); state.search.mockReset()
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
