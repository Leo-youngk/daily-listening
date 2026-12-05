import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { GENERAL_DICT_VERSION, lookupLocal, prefetchLookup } from '../src/lib/dict'
import type { DictShard } from '../src/lib/lookup'

afterEach(() => vi.unstubAllGlobals())

it('导入内容中的库外词直接从完整词典获取中文，预取和再次点击复用请求', async () => {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input).split('?')[0]
    try {
      return new Response(readFileSync(resolve(process.cwd(), '../public', url.replace(/^\//, '')), 'utf8'))
    } catch {
      return new Response('', { status: 404 })
    }
  })
  vi.stubGlobal('fetch', fetchMock)
  prefetchLookup('The compressor runs.', 1)
  const partial = vi.fn()
  const lookup = await lookupLocal('The compressor runs.', 1, partial)
  expect(lookup.entry?.senses.some(s => s.zh.includes('压缩机'))).toBe(true)
  expect(partial).toHaveBeenCalledWith(expect.objectContaining({ term: 'compressor' }))
  const calls = fetchMock.mock.calls.length
  await lookupLocal('The compressor runs.', 1)
  expect(fetchMock).toHaveBeenCalledTimes(calls)
  expect(fetchMock.mock.calls.some(([path]) => String(path).startsWith('/api/'))).toBe(false)
})

it('完整词典包含未出现在内置语料里的技术词和学术词', () => {
  for (const [word, meaning] of [['epistemology', '认识论'], ['acetylcholine', '乙酰胆碱'], ['photosynthesis', '光合作用']]) {
    const path = resolve(process.cwd(), '../public/lexicon', GENERAL_DICT_VERSION, word.slice(0, 3) + '.json')
    const data = JSON.parse(readFileSync(path, 'utf8')) as DictShard
    expect(data.v).toBe(GENERAL_DICT_VERSION)
    expect(data.entries[word].senses.some(s => s.zh.includes(meaning))).toBe(true)
  }
})
