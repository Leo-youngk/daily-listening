// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CfPagesContext, CfEnv } from '../functions/_lib/cf-ai'
import { onRequestPost as explain } from '../functions/api/ai/explain-sentence'
import { onRequestPost as transcribe } from '../functions/api/ai/transcribe-podcast'
import { onRequestPost as lookup } from '../functions/api/lookup'

function makeContext(body: unknown, env: Partial<CfEnv> = {}): CfPagesContext {
  return {
    request: new Request('https://daily-listening.test/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    env: { ASSETS: { fetch: async () => new Response(null, { status: 404 }) }, ...env },
    waitUntil: () => {},
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('Cloudflare Pages AI', () => {
  it('reads a local audio payload sent by the app', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ segments: [{ start: 0, end: 2, text: 'Hello world.' }] })
      .mockResolvedValueOnce({ response: '{"translations":[{"i":0,"zh":"你好，世界。"}]}' })
    const audio = Buffer.alloc(2048, 42).toString('base64')
    const result = await transcribe(makeContext({
      title: 'Test', mimeType: 'audio/wav', audioBase64: `data:audio/wav;base64,${audio}`,
    }, { AI: { run } }))
    expect(run.mock.calls[0][1]).toMatchObject({ audio })
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ sentences: [{ en: 'Hello world.', zh: '你好，世界。' }] })
  })

  it('falls back directly to Workers AI on a Gemini network failure', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network error'))
    vi.stubGlobal('fetch', fetchMock)
    const run = vi.fn().mockResolvedValue({ response: '[TRANSLATION]\n我们继续。\n[BACKBONE]\nWe continue.' })
    const result = await explain(makeContext({ sentence: 'We continue despite the rain.', stream: true }, {
      GEMINI_API_KEY: 'test-only', AI: { run },
    }))
    expect(result.status).toBe(200)
    expect(await result.text()).toContain('我们继续。')
    expect(run).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('normalizes a tokenized phrasal verb returned by Workers AI', async () => {
    const run = vi.fn().mockResolvedValue({ response: {
      term: ['play', 'out'], lemma: 'play out', contextMeaning: '事态如何发展', partOfSpeech: 'phrasal verb',
    } })
    const result = await lookup(makeContext({
      sentence: 'We have no idea how this will play out over the next decade.', word: 'play', wordIndex: 7,
    }, {
      AI: { run },
      ASSETS: { fetch: async () => Response.json({ entries: { 'play out': { lemma: 'play out', senses: [] } } }) },
    }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(await result.json()).toMatchObject({ term: 'play out', contextMeaning: '事态如何发展', source: 'ai' })
  })

  it('tries the second lookup model when the first response does not contain a meaning', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ response: { term: 'play out' } })
      .mockResolvedValueOnce({ choices: [{ message: { content: '{"term":"play out","contextMeaning":"事态发展"}' } }] })
    const result = await lookup(makeContext({
      sentence: 'We have no idea how this will play out over the next decade.', word: 'play', wordIndex: 7,
    }, {
      AI: { run },
      ASSETS: { fetch: async () => Response.json({ entries: { 'play out': { lemma: 'play out', senses: [] } } }) },
    }))
    expect(await result.json()).toMatchObject({ term: 'play out', contextMeaning: '事态发展', source: 'ai' })
    expect(run).toHaveBeenCalledTimes(2)
  })
})
