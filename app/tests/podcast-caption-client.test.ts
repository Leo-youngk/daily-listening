// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { translatePodcastTranscript } from '../src/lib/ai'

afterEach(() => vi.unstubAllGlobals())

it('sends only missing captions and preserves existing Chinese, words and timestamps', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ sentences: [{ i: 7, zh: '补充翻译。', start: 999, end: 1000 }] }))
  vi.stubGlobal('fetch', fetchMock)
  const sentences = [
    { i: 6, start: 0, end: 3, en: 'Keep this.', zh: '保留这句。' },
    { i: 7, start: 3, end: 5, en: 'Translate this.', zh: '' },
  ]
  const keywords = [{ term: 'keep', def: '保留' }]
  const result = await translatePodcastTranscript({ title: 'Test', sentences, keywords, partialClip: true })
  expect(fetchMock.mock.calls[0][0]).toBe('/api/ai/translate-podcast')
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).sentences).toEqual([{ i: 7, start: 3, end: 5, en: 'Translate this.' }])
  expect(result).toEqual({ sentences: [sentences[0], { ...sentences[1], zh: '补充翻译。' }], keywords, partialClip: true })
})

it('makes no network request when the transcript is already translated', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const req = { title: 'Test', sentences: [{ i: 0, start: 0, end: 1, en: 'Hello.', zh: '你好。' }], keywords: [] }
  expect(await translatePodcastTranscript(req)).toBe(req)
  expect(fetchMock).not.toHaveBeenCalled()
})
