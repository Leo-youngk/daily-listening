import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlayerProvider, usePlayer, type YoutubeBridge } from '../src/store/PlayerContext'
import MiniPlayer from '../src/components/MiniPlayer'
import { customEpisodeToManifestItem, youtubeAudioUrl } from '../src/lib/podcasts'
import type { CustomEpisodeRecord } from '../src/lib/db'

const YT_ID = 'J7DzL2_Na80'
const ytEpisode = {
  slug: `yt_${YT_ID}`,
  title: 'MIT Linear Algebra',
  speaker: 'MIT OpenCourseWare',
  show: 'MIT OpenCourseWare',
  cover: 'https://i.ytimg.com/vi/J7DzL2_Na80/hqdefault.jpg',
  youtubeId: YT_ID,
  duration: 2400,
  audioUrls: {
    standard: youtubeAudioUrl(YT_ID, 'standard'),
    high: youtubeAudioUrl(YT_ID, 'high'),
  },
  sentences: [{ i: 0, start: 0, end: 10, en: 'Welcome to linear algebra.', zh: '欢迎来到线性代数。' }],
}

vi.mock('../src/lib/http', () => ({
  fetchJson: async (path: string) => path.includes('manifest') ? [ytEpisode] : ytEpisode,
}))
vi.mock('../src/lib/offline', () => ({
  cacheTalkForReplay: vi.fn(),
  setAudioCachePlayback() {},
  offlineSourceForTalk: () => null,
  prepareOfflineSource: async () => {},
}))

let latestAudio: MockAudio | null = null
class MockAudio extends EventTarget {
  src = ''
  crossOrigin = ''
  preload = ''
  playbackRate = 1
  currentTime = 0
  duration = 2400
  readyState = 4
  paused = true
  ended = false
  seeking = false
  buffered = { length: 0, start: () => 0, end: () => 0 }
  error: { code: number } | null = null
  playCalls = 0
  pauseCalls = 0
  constructor() {
    super()
    latestAudio = this
  }
  getAttribute(name: string) {
    return name === 'src' ? (this.src || null) : null
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }
  load() {}
  play() {
    this.playCalls++
    this.paused = false
    this.dispatchEvent(new Event('play'))
    this.dispatchEvent(new Event('playing'))
    return Promise.resolve()
  }
  pause() {
    this.pauseCalls++
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }
}

let p: ReturnType<typeof usePlayer>
function Controls() { p = usePlayer(); return createElement(MiniPlayer) }
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(async () => {
  localStorage.clear()
  latestAudio = null
  history.replaceState(null, '', '/#/programs')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Audio', MockAudio)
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

describe('YouTube native audio playback & optional video mode', () => {
  it('maps stored YouTube custom episodes to standard/high /api/youtube/audio URLs', () => {
    const record: CustomEpisodeRecord = {
      slug: `yt_${YT_ID}`,
      title: 'MIT Linear Algebra',
      speaker: 'MIT',
      show: 'MIT',
      audioUrl: '',
      cover: '',
      duration: 2400,
      date: '2026-01-01',
      addedAt: 1,
      updatedAt: 1,
      sentences: [],
      keywords: [],
      youtubeId: YT_ID,
    }
    const item = customEpisodeToManifestItem(record)
    expect(item.audioUrls).toEqual({
      standard: `/api/youtube/audio?v=${YT_ID}&q=standard`,
      high: `/api/youtube/audio?v=${YT_ID}&q=high`,
    })
  })

  it('plays imported YouTube episodes natively via <audio>, supports MiniPlayer toggle and quality switching', async () => {
    await act(async () => p.playTalk(ytEpisode.slug))
    expect(p.youtubeVideoMode).toBe(false)
    expect(latestAudio?.src).toBe(`/api/youtube/audio?v=${YT_ID}&q=standard`)
    expect(latestAudio?.playCalls).toBe(1)
    expect(p.playing).toBe(true)

    // MiniPlayer toggles native audio directly without redirecting away from /programs.
    const miniToggle = host.querySelector<HTMLButtonElement>('.mini-player-toggle')!
    await act(async () => miniToggle.click())
    expect(p.playing).toBe(false)
    expect(location.hash).toBe('#/programs')

    // Quality switching moves to high-bitrate AAC while keeping native audio mode.
    await act(async () => p.setQuality('high'))
    expect(latestAudio?.src).toBe(`/api/youtube/audio?v=${YT_ID}&q=high`)
  })

  it('retries /api/youtube/audio once with fresh=1 on error, then surfaces error without looping', async () => {
    await act(async () => p.playTalk(ytEpisode.slug))
    latestAudio!.currentTime = 42

    // First audio error triggers one-shot fresh retry preserving playback position.
    await act(async () => {
      latestAudio!.error = { code: 2 }
      latestAudio!.dispatchEvent(new Event('error'))
    })
    const retriedSrc = latestAudio!.src
    expect(retriedSrc).toMatch(new RegExp(`^/api/youtube/audio\\?v=${YT_ID}&q=standard&fresh=1&r=\\d+$`))
    expect(p.error).toBeNull()

    // Second failure stops retrying and reports the network error.
    await act(async () => {
      latestAudio!.error = { code: 2 }
      latestAudio!.dispatchEvent(new Event('error'))
    })
    expect(latestAudio!.src).toBe(retriedSrc)
    expect(p.error).toContain('网络')
    expect(p.playing).toBe(false)
  })

  it('switches cleanly between native audio mode and YouTube IFrame video mode while preserving position', async () => {
    await act(async () => p.playTalk(ytEpisode.slug))
    latestAudio!.currentTime = 123

    await act(async () => p.setYoutubeVideoMode(true))
    expect(p.youtubeVideoMode).toBe(true)
    expect(latestAudio!.src).toBe('')

    let videoTime = 123
    const bridge: YoutubeBridge = {
      videoId: YT_ID,
      play: vi.fn(),
      pause: vi.fn(),
      seekTo: vi.fn(t => { videoTime = t }),
      setRate: vi.fn(),
      getTime: () => videoTime,
      getDuration: () => 2400,
    }
    await act(async () => p.registerYoutubeBridge(bridge, YT_ID))
    expect(bridge.seekTo).toHaveBeenCalledWith(123)
    expect(bridge.play).toHaveBeenCalledOnce()

    // Advance in video mode and switch back to native audio mode.
    videoTime = 210
    await act(async () => p.setYoutubeVideoMode(false))
    expect(bridge.pause).toHaveBeenCalled()
    expect(p.youtubeVideoMode).toBe(false)
    expect(latestAudio!.src).toBe(`/api/youtube/audio?v=${YT_ID}&q=standard`)
    await act(async () => latestAudio!.dispatchEvent(new Event('loadedmetadata')))
    expect(latestAudio!.currentTime).toBe(210)
  })
})
