import 'fake-indexeddb/auto'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import PodcastImportSheet from '../src/components/PodcastImportSheet'
import { db } from '../src/lib/db'
import { refreshYoutubeEpisodeCaptions } from '../src/lib/podcasts'

// These tests cover the in-app fallback used when the background engine is unreachable.
vi.mock('../src/lib/engine-client', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/engine-client')>(),
  registerWithEngine: vi.fn(async () => false),
  forgetEngineEpisode: vi.fn(),
}))

vi.mock('../src/components/ui/sheet', () => ({
  Sheet: ({ children }: { children: React.ReactNode }) => children,
  SheetContent: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
  SheetTitle: ({ children }: { children: React.ReactNode }) => createElement('h1', null, children),
}))

it.each([false, true])('opens the player before captions, coalesces refresh, saves once (playlist=%s)', async withPlaylist => {
  history.replaceState(null, '', '#/programs')
  const playlist = { id: 'interviews', title: 'Interviews', slugs: [], updatedAt: 1 }
  const el = document.createElement('div')
  document.body.append(el)
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const result = { videoId: 'abcdefghijk', title: 'Long interview', author: 'Author', duration: 13202,
    cover: 'https://example.org/thumb.png', url: 'https://www.youtube.com/watch?v=abcdefghijk' }
  let complete!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { complete = resolve })
  const fetcher = vi.fn(async (url: string) => url.startsWith('/api/youtube/search')
    ? Response.json({ results: [result] }) : pending)
  vi.stubGlobal('fetch', fetcher)
  try {
    if (withPlaylist) await db.playlists.put(playlist)
    await act(async () => root.render(createElement(PodcastImportSheet, {
      open: true, onClose() {},
      ...(withPlaylist && { playlists: [playlist], defaultPlaylist: playlist.id }),
    })))
    const tab = Array.from(el.querySelectorAll<HTMLButtonElement>('[role=tab]')).find(b => b.textContent === 'YouTube')!
    await act(async () => tab.click())
    const search = el.querySelector<HTMLInputElement>('[aria-label="搜索 YouTube 视频"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'interview')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => search.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[aria-label="导入 Long interview"]')!.click()
      await vi.waitFor(() => expect(location.hash).toBe('#/talk/yt_abcdefghijk'))
    })
    expect((await db.customEpisodes.get('yt_abcdefghijk'))?.sentences).toEqual([])
    if (withPlaylist) expect((await db.playlists.get(playlist.id))?.slugs).toEqual(['yt_abcdefghijk'])
    const playerJob = refreshYoutubeEpisodeCaptions('yt_abcdefghijk')
    expect(playerJob).toBe(refreshYoutubeEpisodeCaptions('yt_abcdefghijk'))
    complete(Response.json({ ...result, hasCaptions: true, sentences: [{ i: 0, start: 0, end: 1, en: 'Hello', zh: '你好' }] }))
    expect((await playerJob).sentences[0].en).toBe('Hello')
    expect(fetcher.mock.calls.filter(([url]) => url.startsWith('/api/youtube/import'))).toHaveLength(1)
    expect(await db.customEpisodes.count()).toBe(1)
    if (withPlaylist) expect((await db.playlists.get(playlist.id))?.slugs).toEqual(['yt_abcdefghijk'])
  } finally {
    await act(async () => root.unmount())
    el.remove()
    await db.customEpisodes.clear()
    await db.playlists.clear()
    await db.subtitleTranslations.clear()
    vi.unstubAllGlobals()
  }
})
