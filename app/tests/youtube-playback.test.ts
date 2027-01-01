import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PlayerProvider, usePlayer, type YoutubeBridge } from '../src/store/PlayerContext'
import { youtubeErrorMessage } from '../src/components/YouTubeEmbed'

const episodes = ['aaaaaaaaaaa', 'bbbbbbbbbbb'].map(id => ({
  slug: 'yt_' + id, youtubeId: id, duration: 100, audioUrls: { standard: 'youtube://' + id },
  sentences: [{ i: 0, start: 0, end: 100, en: 'Speech', zh: '' }],
}))
vi.mock('../src/lib/http', () => ({
  fetchJson: async (path: string) => path.includes('manifest') ? episodes : episodes.find(ep => path.includes(ep.slug)),
}))
vi.mock('../src/lib/offline', () => ({
  cacheTalkForReplay() {}, setAudioCachePlayback() {}, offlineSourceForTalk: () => null, prepareOfflineSource: async () => {},
}))

class TestAudio extends EventTarget {
  currentTime = 0
  duration = 0
  readyState = 0
  paused = true
  ended = false
  seeking = false
  buffered = { length: 0 }
  error = null
  pause() {}
  removeAttribute() {}
  load() {}
}
let p: ReturnType<typeof usePlayer>
function Controls() { p = usePlayer(); return null }
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const bridge = (n = 0) => ({
  videoId: episodes[n].youtubeId, play: vi.fn(), pause: vi.fn(), seekTo: vi.fn(), setRate: vi.fn(), getTime: () => 0, getDuration: () => 100,
} satisfies YoutubeBridge)
const select = async (n = 0) => { await act(async () => p.playTalk(episodes[n].slug)) }
const register = async (b: YoutubeBridge) => { await act(async () => p.registerYoutubeBridge(b, b.videoId)) }

beforeEach(async () => {
  localStorage.clear()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Audio', TestAudio)
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(PlayerProvider, null, createElement(Controls))))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('search-import route and early repeated clicks produce exactly one attempt when its bridge becomes ready', async () => {
  await select()
  const b = bridge()
  await act(async () => { p.toggle(); p.toggle() })
  expect(b.play).not.toHaveBeenCalled()
  expect(p.notice).toContain('就绪')
  await register(b)
  expect(b.play).toHaveBeenCalledOnce()
  await register(b)
  expect(b.play).toHaveBeenCalledOnce()
  expect(p.playing).toBe(false)
  await act(async () => p.onYoutubeState({ videoId: b.videoId, playing: true, time: 1 }))
  expect(p.playing).toBe(true)
})
it('consumes the intent when the matching iframe registered before the route selected it', async () => {
  const b = bridge()
  await register(b)
  expect(b.play).not.toHaveBeenCalled()
  await select()
  expect(b.play).toHaveBeenCalledOnce()
  expect(p.youtubeBridgeReady).toBe(true)
})
it('different video ids cannot consume or overwrite the active video intent', async () => {
  await select()
  const a = bridge()
  const b = bridge(1)
  await select(1)
  await register(a)
  expect(a.play).not.toHaveBeenCalled()
  await register(b)
  expect(b.play).toHaveBeenCalledOnce()
  await act(async () => {
    p.onYoutubeState({ videoId: a.videoId, playing: true, error: 'stale failure' })
    p.registerYoutubeBridge(null, a.videoId)
  })
  expect(p.error).toBeNull()
  expect(p.playing).toBe(false)
  expect(p.youtubeBridgeReady).toBe(true)
})
it('cancel/pause before readiness does not unexpectedly play', async () => {
  await select()
  await act(async () => p.pause())
  const b = bridge()
  await register(b)
  expect(b.play).not.toHaveBeenCalled()
  await act(async () => p.toggle())
  expect(b.play).toHaveBeenCalledOnce()
})
it('autoplay refusal requests a real user gesture without looping or falsely reporting playback', async () => {
  await select()
  const b = bridge()
  await register(b)
  await act(async () => p.onYoutubeState({ videoId: b.videoId, playing: false, buffering: false, autoplayBlocked: true }))
  expect(p.notice).toContain('直接点按')
  expect(p.playing).toBe(false)
  expect(b.play).toHaveBeenCalledOnce()
  await register(b)
  expect(b.play).toHaveBeenCalledOnce()
  await act(async () => p.toggle())
  expect(b.play).toHaveBeenCalledTimes(2)
  await act(async () => p.onYoutubeState({ videoId: b.videoId, playing: true }))
  expect(p.notice).toBeNull()
  expect(p.playing).toBe(true)
})
it('retry recreates the iframe and consumes a new one-shot request', async () => {
  await select()
  const a = bridge()
  await register(a)
  await act(async () => {
    p.registerYoutubeBridge(null, a.videoId)
    p.onYoutubeState({ videoId: a.videoId, error: youtubeErrorMessage(153), playing: false })
  })
  expect(p.error).toContain('153')
  const oldRetry = p.youtubeRetry
  await act(async () => p.retry())
  expect(p.youtubeRetry).toBe(oldRetry + 1)
  const b = bridge()
  await register(b)
  expect(b.play).toHaveBeenCalledOnce()
  expect(p.error).toBeNull()
})
it('YouTube official error codes retain their distinct causes', () => {
  expect(youtubeErrorMessage(100)).toContain('私密')
  expect(youtubeErrorMessage(101)).toContain('不允许站内')
  expect(youtubeErrorMessage(150)).toContain('不允许站内')
  expect(youtubeErrorMessage(153)).toContain('来源')
  expect(youtubeErrorMessage(5)).toContain('HTML5')
})

it('does not carry an unconsumed play intent through backgrounding', async () => {
  await select()
  const b = bridge()
  const visibility = vi.spyOn(document, 'visibilityState', 'get')
  try {
    visibility.mockReturnValue('hidden')
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    visibility.mockReturnValue('visible')
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    await register(b)
    expect(b.play).not.toHaveBeenCalled()
    await act(async () => p.toggle())
    expect(b.play).toHaveBeenCalledOnce()
  } finally { visibility.mockRestore() }
})
