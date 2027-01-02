import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PlayerProvider, usePlayer } from '../src/store/PlayerContext'

const original = 'https://podcast.example/episode.m4a'
const proxy = '/api/podcasts/audio-proxy?url=' + encodeURIComponent(original)
const episode = { slug: 'pod-smoke', title: 'Test podcast', duration: 100, audioUrls: { standard: proxy, high: proxy }, sentences: [
  { i: 0, start: 0, end: 100, en: 'Synthetic speech.', zh: '' },
] }
vi.mock('../src/lib/http', () => ({ fetchJson: async (path: string) => path.includes('manifest') ? [episode] : episode }))
vi.mock('../src/lib/offline', () => ({
  cacheTalkForReplay() {}, setAudioCachePlayback() {}, offlineSourceForTalk: () => null, prepareOfflineSource: async () => {},
}))

let media: TestAudio, player: ReturnType<typeof usePlayer>
class TestAudio extends EventTarget {
  currentTime = 0
  duration = 100
  readyState = 4
  paused = true
  ended = false
  seeking = false
  buffered = { length: 1, start: () => 0, end: () => 100 }
  error: { code: number } | null = null
  source = ''
  crossOrigin: string | null = 'anonymous'
  playCalls = 0
  constructor() { super(); media = this }
  get src() { return this.source }
  set src(value: string) {
    this.source = value; this.error = null; this.currentTime = 0
    this.dispatchEvent(new Event('loadedmetadata'))
  }
  getAttribute(name: string) { return name === 'src' ? this.source : null }
  removeAttribute(name: string) { if (name === 'crossorigin') this.crossOrigin = null }
  load() {}
  async play() { this.playCalls++; this.paused = false; this.dispatchEvent(new Event('play')); this.dispatchEvent(new Event('playing')) }
  pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')) } }
}
function Controls() {
  const p = usePlayer()
  useEffect(() => { player = p }, [p])
  return null
}
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Audio', TestAudio)
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
})
afterEach(() => vi.unstubAllGlobals())

it('falls back to the exact publisher audio without CORS, preserves position, and manual retry restores the proxy', async () => {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(PlayerProvider, null, createElement(Controls))))
    await act(async () => player.playTalk('pod-smoke'))
    expect(media.src).toBe(proxy)
    expect(media.crossOrigin).toBe('anonymous')
    await act(async () => {
      media.currentTime = 32
      media.error = { code: 2 }
      media.dispatchEvent(new Event('error'))
    })
    expect(media.src).toBe(original)
    expect(media.crossOrigin).toBeNull()
    expect(media.currentTime).toBe(32)
    expect(media.playCalls).toBe(2)
    await act(async () => { media.error = { code: 2 }; media.dispatchEvent(new Event('error')) })
    expect(media.playCalls).toBe(2)
    expect(player.error).toContain('播客源暂时无法播放')
    await act(async () => player.retry())
    expect(media.src).toContain('/api/podcasts/audio-proxy?')
    expect(media.src).toContain('fresh=1')
    expect(media.crossOrigin).toBe('anonymous')
    expect(media.currentTime).toBe(32)
  } finally { await act(async () => root.unmount()); host.remove() }
})
