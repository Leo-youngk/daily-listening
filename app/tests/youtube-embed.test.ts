import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import YouTubeEmbed, { resetYoutubeIframeApiLoader } from '../src/components/YouTubeEmbed'

type Player = InstanceType<NonNullable<typeof window.YT>['Player']>
type Events = NonNullable<ConstructorParameters<NonNullable<typeof window.YT>['Player']>[1]['events']>
const id = 'abcdefghijk'
let root: ReturnType<typeof createRoot>
let el: HTMLDivElement
let events: Events
const register = vi.fn()
const update = vi.fn()
const player: Player = {
  playVideo: vi.fn(), pauseVideo: vi.fn(), seekTo: vi.fn(), setPlaybackRate: vi.fn(),
  getPlayerState: () => 2, getCurrentTime: () => 37, getDuration: () => 360, loadVideoById: vi.fn(), destroy: vi.fn(),
}
const init = vi.fn(function (_: HTMLElement, opts: { events: Events }) {
  events = opts.events
  return player
})
const mount = (videoId = id) => act(async () => {
  root.render(createElement(YouTubeEmbed, {
    videoId, initialRate: 1.25, position: 37.5, onRegister: register, onStateChange: update,
  }))
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('YT', { Player: init })
  vi.stubGlobal('onYouTubeIframeAPIReady', undefined)
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(async () => {
  await act(async () => root.unmount())
  el.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  resetYoutubeIframeApiLoader()
})

it('mounts the inline player with the actual site origin, even if the sync script fails', async () => {
  vi.stubGlobal('YT', undefined)
  await mount()
  const frame = el.querySelector('iframe')!
  const url = new URL(frame.src)
  expect(url.origin + url.pathname).toBe('https://www.youtube.com/embed/' + id)
  expect(url.searchParams.get('origin')).toBe(location.origin)
  expect(url.searchParams.get('playsinline')).toBe('1')
  expect(url.searchParams.get('enablejsapi')).toBe('1')
  expect(frame.referrerPolicy).toBe('strict-origin-when-cross-origin')
  expect(frame.allowFullscreen).toBe(true)
  const script = document.querySelector('script[src="https://www.youtube.com/iframe_api"]')!
  await act(async () => script.dispatchEvent(new Event('error')))
  expect(el.querySelector('iframe')).toBe(frame)
  expect(el.textContent).toContain('同步')
  expect(update.mock.lastCall?.[0].error).toBeUndefined()
  vi.stubGlobal('YT', { Player: init })
  await act(async () => el.querySelector('button')!.click())
  expect(init).toHaveBeenCalledTimes(1)
})

it.each([
  [2, '链接无效'], [5, '浏览器'], [100, '私密'], [101, '内嵌'], [150, '内嵌'], [153, '来源'], [999, '暂时无法播放'],
] as const)('keeps YouTube error %i local and native controls accessible; retry replaces only the iframe', async (code, message) => {
  await mount()
  const frame = el.querySelector('iframe')!
  const previous = events
  await act(async () => {
    events.onError!({ data: code })
    events.onReady!({ target: player })
  })
  expect(el.querySelectorAll('[role="alert"]')).toHaveLength(1)
  expect(el.textContent).toContain(message)
  expect(el.textContent).not.toContain('作者')
  expect(frame.parentElement?.contains(el.querySelector('[role="alert"]'))).toBe(false)
  expect(el.querySelector('a')?.href).toBe('https://www.youtube.com/watch?v=' + id + '&t=37s')
  expect(update.mock.calls.some(([state]) => state.error)).toBe(false)
  await act(async () => el.querySelector('button')!.click())
  expect(el.querySelector('iframe')).not.toBe(frame)
  expect(init).toHaveBeenCalledTimes(2)
  expect(player.destroy).toHaveBeenCalledOnce()
  await act(async () => previous.onError!({ data: code }))
  expect(el.querySelector('[role="alert"]')).toBeNull()
})

it('resumes sync after a native play, and ignores stale callbacks from the last video', async () => {
  await mount()
  const previous = events
  await act(async () => {
    events.onReady!({ target: player })
    events.onAutoplayBlocked!()
  })
  expect(el.textContent).toContain('自动播放')
  expect(player.playVideo).not.toHaveBeenCalled()
  const bridge = register.mock.lastCall![0]
  bridge.play()
  expect(player.playVideo).toHaveBeenCalledOnce()
  await act(async () => {
    events.onError!({ data: 150 })
    events.onStateChange!({ target: player, data: 1 })
  })
  expect(el.querySelector('[role="alert"]')).toBeNull()
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ videoId: id, time: 37, playing: true }))
  await mount('zyxwvutsrqp')
  await act(async () => previous.onError!({ data: 100 }))
  expect(el.querySelector('[role="alert"]')).toBeNull()
  expect(el.querySelector('iframe')?.src).toContain('/embed/zyxwvutsrqp?')
})

it('attaches the bridge after a slow script without recreating the native player', async () => {
  vi.stubGlobal('YT', undefined)
  await mount()
  const frame = el.querySelector('iframe')
  await act(async () => vi.advanceTimersByTime(19_000))
  expect(el.textContent).toContain('较慢')
  vi.stubGlobal('YT', { Player: init })
  await act(async () => window.onYouTubeIframeAPIReady!())
  await act(async () => events.onReady!({ target: player }))
  expect(init).toHaveBeenCalledOnce()
  expect(el.querySelector('iframe')).toBe(frame)
  expect(el.textContent).not.toContain('较慢')
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ videoId: id }))
  document.querySelector('script[src="https://www.youtube.com/iframe_api"]')?.remove()
})

it('offers a manual retry for a stalled stream without interrupting it, and clears it on playback', async () => {
  await mount()
  const frame = el.querySelector('iframe')
  await act(async () => {
    events.onReady!({ target: player })
    events.onStateChange!({ data: 3, target: player })
    vi.advanceTimersByTime(10_000)
  })
  expect(el.querySelector('[role="alert"]')).toBeNull()
  await act(async () => {
    events.onStateChange!({ data: 3, target: player })
    vi.advanceTimersByTime(6_000)
  })
  expect(el.textContent).toContain('缓冲')
  expect(init).toHaveBeenCalledOnce()
  expect(player.playVideo).not.toHaveBeenCalled()
  expect(el.querySelector('iframe')).toBe(frame)
  await act(async () => events.onStateChange!({ data: 1, target: player }))
  expect(el.querySelector('[role="alert"]')).toBeNull()
  await act(async () => {
    register.mock.lastCall![0].play()
    events.onStateChange!({ data: 2, target: player })
    vi.advanceTimersByTime(30_000)
  })
  expect(el.querySelector('[role="alert"]')).toBeNull()
})
