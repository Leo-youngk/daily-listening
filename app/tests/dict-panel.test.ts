import fc from 'fast-check'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import DictPanel from '../src/components/DictPanel'

const state = vi.hoisted(() => ({ lookupContext: vi.fn() }))
vi.mock('../src/lib/dict', () => ({
  lookupLocal: async (_sentence: string, _index: number, partial: (value: unknown) => void) => {
    const value = { term: 'compressor', entry: { lemma: 'compressor', senses: [{ pos: 'n.', zh: '压缩机' }] } }
    partial(value)
    return value
  },
  lookupContext: state.lookupContext,
  readCachedSense: () => null,
  senseCacheKeyOf: (request: { sentence: string }) => request.sentence,
}))
vi.mock('../src/lib/clips', () => ({ speakWord: () => {} }))
vi.mock('../src/lib/wordbook', () => ({ loadWordbookMap: async () => new Map() }))
vi.mock('../src/components/ui/sheet', () => ({
  Sheet: ({ children }: { children: React.ReactNode }) => children,
  SheetContent: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  SheetTitle: ({ children }: { children: React.ReactNode }) => createElement('h1', {}, children),
}))
let root: Root
let host: HTMLDivElement
const target = { word: 'compressor', wordIndex: 1, sentence: 'A compressor is running.' }

beforeEach(() => {
  state.lookupContext.mockReset()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('点词直接显示中文，不调用 AI，主动解释期间仍可读取词典释义', async () => {
  state.lookupContext.mockImplementation(() => new Promise(() => {}))
  await act(async () => root.render(createElement(DictPanel, { target, onClose: () => {} })))
  expect(host.textContent).toContain('压缩机')
  expect(host.textContent).not.toContain('本句义')
  expect(state.lookupContext).not.toHaveBeenCalled()
  const button = [...host.querySelectorAll('button')].find(button => button.textContent === '结合原句解释')!
  await act(async () => button.click())
  expect(state.lookupContext).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('压缩机')
  expect(host.textContent).toContain('正在解释本句')

  await act(async () => root.render(createElement(DictPanel, {
    target: { ...target, sentence: 'Another compressor has started.' }, onClose: () => {},
  })))
  expect(state.lookupContext).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('结合原句解释')
})


it('P30 changing tapped contexts always shows the dictionary without spending an AI request', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.string({ minLength: 1, maxLength: 100 }), { minLength: 1, maxLength: 15 }), async contexts => {
    state.lookupContext.mockClear()
    for (const sentence of contexts) {
      await act(async () => root.render(createElement(DictPanel, { target: { ...target, sentence }, onClose() {} })))
      expect(host.textContent).toContain('压缩机')
      expect(state.lookupContext).not.toHaveBeenCalled()
    }
  }), { numRuns: 30 })
})
