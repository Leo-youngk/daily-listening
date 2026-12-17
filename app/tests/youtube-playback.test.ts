import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Player from '../src/pages/Player'
import { PlayerProvider, usePlayer } from '../src/store/PlayerContext'
import { resetYoutubeIframeApiLoader } from '../src/components/YouTubeEmbed'
import { loadProgress, saveProgress, saveSettings } from '../src/lib/storage'

const episode = {
  slug: 'bridge-test', youtubeId: 'abcdefghijk', title: 'Bridge test', duration: 100,
  audioUrls: { standard: 'youtube://abcdefghijk' },
  sentences: [
    { i: 0, start: 0, end: 9, en: 'Hello.', zh: '你好。' },
    { i: 1, start: 9, end: 20, en: 'Welcome.', zh: '欢迎。' },
    { i: 2, start: 20, end: 100, en: 'Later.', zh: '稍后。' },
  ],
}
const next = { ...episode, slug: 'another', youtubeId: 'zyxwvutsrqp', audioUrls: { standard: 'youtube://zyxwvutsrqp' } }
vi.mock('../src/lib/http', () => ({
  fetchJson: async (path: string) => path.includes('manifest') ? [episode, next] : path.includes(next.slug) ? next : episode,
}))
vi.mock('../src/lib/podcasts', () => ({ listCustomEpisodes: async () => [] }))
vi.mock('../src/hooks/useCards', () => ({ useCards: () => ({ cards: new Map(), ready: true }) }))
vi.mock('../src/lib/wordbook', () => ({ loadWordbookMap: async () => new Map() }))

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
let controls: ReturnType<typeof usePlayer>
function Screen({ slug }: { slug: string }) {
  const player = usePlayer()
  useEffect(() => { controls = player }, [player])
  return createElement(Player, { slug, key: slug })
}

beforeEach(async () => {
  localStorage.clear()
  saveSettings({ playerView: 'play', hideZh: false })
  saveProgress(episode.slug, 37, episode.duration)
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('YT', undefined)
  vi.stubGlobal('onYouTubeIframeAPIReady', undefined)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(PlayerProvider, null, createElement(Screen, { slug: episode.slug }))))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.querySelector('script[src="https://www.youtube.com/iframe_api"]')?.remove()
  resetYoutubeIframeApiLoader()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

// Emulate the platform API; mount the real Player, clock and subtitle UI.
async function attach(state: number, time: number, early = false) {
  const frame = host.querySelector('iframe')
  expect(frame).not.toBeNull()
  await act(async () => vi.advanceTimersByTime(19_000))
  const target = {
    getPlayerState: () => state, getCurrentTime: () => time, getDuration: () => episode.duration,
    seekTo: vi.fn((value: number) => { time = value }), setPlaybackRate: vi.fn(),
    pauseVideo: vi.fn(), playVideo: vi.fn(), destroy: vi.fn(), loadVideoById: vi.fn(),
    advance: () => { time += 1.2 },
  }
  type Events = NonNullable<ConstructorParameters<NonNullable<typeof window.YT>['Player']>[1]['events']>
  vi.stubGlobal('YT', { Player: function (_: HTMLElement, opts: { events: Events }) {
    if (early) opts.events.onStateChange!({ target, data: state })
    opts.events.onReady!({ target }) // No onStateChange replay for earlier native interaction.
    return target
  } })
  await act(async () => window.onYouTubeIframeAPIReady!())
  expect(host.querySelector('iframe')).toBe(frame)
  return target
}

it('keeps native playback and follows both subtitle languages when the bridge joins late', async () => {
  const target = await attach(1, 8)
  expect.soft(target.seekTo).not.toHaveBeenCalled()
  const toggle = host.querySelector<HTMLButtonElement>('.player-toggle')!
  expect.soft(toggle.getAttribute('aria-label')).toBe('暂停')
  const cue = () => ['.now-line-en', '.now-line-zh'].map(selector => host.querySelector(selector)?.textContent)
  expect.soft(cue()).toEqual(['Hello.', '你好。'])
  target.advance()
  await act(async () => vi.advanceTimersByTime(250))
  expect.soft(cue()).toEqual(['Welcome.', '欢迎。'])
  await act(async () => toggle.click())
  expect.soft(target.pauseVideo).toHaveBeenCalledOnce()
  expect(target.playVideo).not.toHaveBeenCalled()
})

it.each([[-1, 0], [5, 0]])('resumes the bookmark on an idle player (%i)', async (state, time) => {
  const target = await attach(state, time)
  expect(target.seekTo).toHaveBeenCalledExactlyOnceWith(37, true)
})

it.each([[3, 0], [2, 8], [0, 100], [5, 8], [-1, 8]])('does not rewind native state %i to a stale bookmark', async (state, time) => {
  const target = await attach(state, time)
  expect(target.seekTo).not.toHaveBeenCalled()
  expect(controls.buffering).toBe(state === 3)
})

it.each([0, 13])('honors an explicit seek to %i even before the bridge is ready', async at => {
  await act(async () => controls.playTalk(episode.slug, at))
  const target = await attach(1, 8)
  expect(target.seekTo).toHaveBeenCalledExactlyOnceWith(at, true)
})

it('retains a bookmark through an early CUED event before registration', async () => {
  const target = await attach(5, 0, true)
  expect(target.seekTo).toHaveBeenCalledExactlyOnceWith(37, true)
})

it('never copies the old iframe clock into the next video on a direct switch', async () => {
  await attach(1, 8)
  saveProgress(next.slug, 51, next.duration)
  vi.stubGlobal('YT', undefined)
  resetYoutubeIframeApiLoader()
  await act(async () => {
    controls.playTalk(next.slug)
    root.render(createElement(PlayerProvider, null, createElement(Screen, { slug: next.slug })))
  })
  expect(loadProgress()[episode.slug].pos).toBe(8)
  expect(loadProgress()[next.slug].pos).toBe(51)
  const target = await attach(-1, 0)
  expect(target.seekTo).toHaveBeenCalledExactlyOnceWith(51, true)
})
