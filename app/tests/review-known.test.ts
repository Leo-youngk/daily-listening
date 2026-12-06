import fc from 'fast-check'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Review from '../src/pages/Review'

const state = vi.hoisted(() => ({
  markKnown: vi.fn(),
  words: [
    { word: 'reluctant', zh: '不情愿的', ph: 'test', rank: 1, tier: 6, index: 0 },
    { word: 'perceive', zh: '察觉', ph: 'test', rank: 2, tier: 6, index: 1 },
  ],
}))
vi.mock('../src/store/PlayerContext', () => ({ usePlayer: () => ({ pause: () => {} }) }))
vi.mock('../src/lib/db', () => ({ db: { cards: { toArray: async () => [], get: async () => undefined } } }))
vi.mock('../src/lib/srs', () => ({
  dueCards: async () => [], introducedToday: async () => 0, markKnown: state.markKnown,
  GRADES: [], Rating: {}, LEARN_AHEAD_MS: 1000, formatInterval: () => '',
  addToReview: vi.fn(), rate: vi.fn(), previewDue: vi.fn(),
}))
vi.mock('../src/lib/wordbook', () => ({
  loadWordbook: async () => state.words,
  loadWordbookMap: async () => new Map(state.words.map(w => [w.word, w])),
  examplesFor: async () => [], clipUrl: async () => '',
}))
vi.mock('../src/lib/clips', () => ({
  speakWord: () => {}, stopClip: () => {}, playClip: async () => {}, prefetchClip: () => {},
}))
let root: Root
let host: HTMLDivElement
const click = async (text: string) => {
  const button = [...host.querySelectorAll('button')].find(button => button.textContent === text)!
  expect(button).toBeTruthy()
  await act(async () => button.click())
}

beforeEach(async () => {
  state.markKnown.mockReset().mockResolvedValue(undefined)
  localStorage.clear()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(Review)))
  await click('开始')
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals() })

it('认识后保留当前词并显示中文，再按下一词继续', async () => {
  expect(host.querySelector('.review-word')?.textContent).toBe('reluctant')
  expect(host.querySelector('.review-meaning')).toBeNull()
  await click('认识')
  expect(host.querySelector('.review-word')?.textContent).toBe('reluctant')
  expect(host.querySelector('.review-meaning')?.textContent).toBe('不情愿的')
  expect(state.markKnown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ term: 'reluctant', meaning: '不情愿的' }))
  await click('下一个')
  expect(host.querySelector('.review-word')?.textContent).toBe('perceive')
  expect(host.querySelector('.review-meaning')).toBeNull()
})

it('保存失败时仍显示中文，重试成功后再继续', async () => {
  state.markKnown.mockRejectedValueOnce(new Error('quota'))
  await click('认识')
  expect(host.querySelector('.review-meaning')?.textContent).toBe('不情愿的')
  expect(host.querySelector('[role=alert]')?.textContent).toContain('保存失败')
  await click('重试保存')
  expect(state.markKnown).toHaveBeenCalledTimes(2)
  expect(host.querySelector('[role=alert]')).toBeNull()
  await click('下一个')
  expect(host.querySelector('.review-word')?.textContent).toBe('perceive')
})


it('P26 recognition always reveals Chinese before advancing, across generated save failures', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), async failures => {
    await act(async () => root.unmount())
    state.markKnown.mockReset()
    for (let n = 0; n < failures; n++) state.markKnown.mockRejectedValueOnce(new Error('quota'))
    state.markKnown.mockResolvedValue(undefined)
    root = createRoot(host)
    await act(async () => root.render(createElement(Review)))
    await click('开始')
    await click('认识')
    expect(host.querySelector('.review-word')?.textContent).toBe('reluctant')
    expect(host.querySelector('.review-meaning')?.textContent).toBe('不情愿的')
    for (let n = 0; n < failures; n++) {
      expect(host.querySelector('[role=alert]')).toBeTruthy()
      await click('重试保存')
    }
    expect(host.querySelector('[role=alert]')).toBeNull()
    await click('下一个')
    expect(host.querySelector('.review-word')?.textContent).toBe('perceive')
    expect(host.querySelector('.review-meaning')).toBeNull()
  }), { numRuns: 20 })
})
