import fc from 'fast-check'
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PlayerProvider, usePlayerActions, usePlayerClock, usePlayerPosition } from '../src/store/PlayerContext'
import { loadProgress } from '../src/lib/storage'

const episode = { slug: 'clock-test', duration: 100, audioUrls: { standard: '/test.mp3' }, sentences: [
  { i: 0, start: 0, end: 50, en: 'First sentence.', zh: '' },
  { i: 1, start: 50, end: 100, en: 'Second sentence.', zh: '' },
] }
vi.mock('../src/lib/http', () => ({ fetchJson: async (path: string) => path.includes('manifest') ? [episode] : episode }))
vi.mock('../src/lib/offline', () => ({
  cacheTalkForReplay() {}, setAudioCachePlayback() {}, offlineSourceForTalk: () => null, prepareOfflineSource: async () => {},
}))

class TestAudio extends EventTarget {
  currentTime = 0
  duration = 100
  readyState = 4
  paused = true
  ended = false
  seeking = false
  buffered = { length: 1, start: () => 0, end: () => 100 }
  error = null
  source = ''
  constructor() { super(); audios.push(this) }
  get src() { return this.source }
  set src(value: string) { this.source = value; this.dispatchEvent(new Event('loadedmetadata')) }
  async play() { this.paused = false; this.dispatchEvent(new Event('play')); this.dispatchEvent(new Event('playing')) }
  pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')) } }
  removeAttribute() {}
  load() {}
}
const audios: TestAudio[] = []
let fastRenders = 0
let transcriptRenders = 0
let playTalk: (slug: string) => void
let flushProgress: () => boolean
function Clock() {
  fastRenders++
  return createElement('div', { id: 'time' }, usePlayerClock().time)
}
function Position() {
  transcriptRenders++
  const position = usePlayerPosition()
  return createElement('div', { id: 'position' }, `${position.currentIdx}/${position.finished}`)
}
function Controls() {
  const actions = usePlayerActions()
  useEffect(() => { playTalk = actions.playTalk; flushProgress = actions.flushProgress }, [actions])
  return null
}

beforeEach(() => {
  localStorage.clear(); audios.length = 0; fastRenders = 0; transcriptRenders = 0
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Audio', TestAudio)
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
})
afterEach(() => vi.unstubAllGlobals())

it('时钟推进只更新进度条；换句和播放结束才通知文稿', async () => {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(PlayerProvider, null,
      createElement(Clock, { key: 'clock' }), createElement(Position, { key: 'position' }), createElement(Controls, { key: 'controls' }),
    )))
    await act(async () => playTalk('clock-test'))
    const audio = audios.at(-1)!
    const before = { fast: fastRenders, transcript: transcriptRenders }
    for (const time of [1, 2, 3]) {
      await act(async () => { audio.currentTime = time; audio.dispatchEvent(new Event('timeupdate')) })
    }
    expect(fastRenders).toBe(before.fast + 3)
    expect(transcriptRenders).toBe(before.transcript)
    expect(host.querySelector('#time')?.textContent).toBe('3')
    await act(async () => { audio.currentTime = 55; audio.dispatchEvent(new Event('timeupdate')) })
    expect(transcriptRenders).toBe(before.transcript + 1)
    expect(host.querySelector('#position')?.textContent).toBe('1/false')
    await act(async () => { audio.currentTime = 100; audio.pause() })
    expect(host.querySelector('#position')?.textContent).toBe('1/true')
  } finally { await act(async () => root.unmount()); host.remove() }
})

it('切换主题刷新前可以立即保存当前真实音频位置，不等待定时器或卸载事件', async () => {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(PlayerProvider, null, createElement(Controls))))
    await act(async () => playTalk('clock-test'))
    audios.at(-1)!.currentTime = 29.4
    expect(flushProgress()).toBe(true)
    expect(loadProgress()['clock-test']).toMatchObject({ pos: 29.4, duration: 100 })
  } finally { await act(async () => root.unmount()); host.remove() }
})


it('P29 arbitrary clock ticks within a sentence do not render the transcript, and progress flush uses the latest clock', async () => {
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 49 }), { minLength: 1, maxLength: 15 }), async times => {
    const host = document.createElement('div'); document.body.append(host)
    const root = createRoot(host)
    try {
      localStorage.clear()
      await act(async () => root.render(createElement(PlayerProvider, null, createElement(Position), createElement(Controls))))
      await act(async () => playTalk('clock-test'))
      const before = transcriptRenders, audio = audios.at(-1)!
      for (const time of times) await act(async () => { audio.currentTime = time; audio.dispatchEvent(new Event('timeupdate')) })
      expect(transcriptRenders).toBe(before)
      expect(flushProgress()).toBe(true)
      expect(loadProgress()['clock-test'].pos).toBe(times.at(-1))
    } finally { await act(async () => root.unmount()); host.remove() }
  }), { numRuns: 30 })
})
