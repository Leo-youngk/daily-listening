// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateLingTranslation, LING_MODEL } from '../functions/_lib/ling'
import { translatePodcastSentences } from '../functions/_lib/podcast-translation'
import { onRequestPost as transcribe } from '../functions/api/ai/transcribe-podcast'
import { onRequestPost as translate } from '../functions/api/ai/translate-podcast'

const line = (i: number) => ({ i, start: i * 2, end: i * 2 + 2, en: `Sentence number ${i}.` })
const reply = (translations: Array<{ i: number; zh: string }>) => Response.json({
  choices: [{ message: { content: JSON.stringify({ translations }) }, finish_reason: 'stop' }],
})

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('built-in Ling podcast translation', () => {
  it('translates imported captions without an audio URL or ASR binding', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply([{ i: 8, zh: '保留原来的时间轴。' }]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await translate({
      request: new Request('https://app.test/api/ai/translate-podcast', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sentences: [line(8)] }),
      }),
      env: { LING_API_KEY: 'test-secret', ASSETS: { fetch } }, waitUntil: () => {},
    })
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ sentences: [{ ...line(8), zh: '保留原来的时间轴。' }] })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects duplicate caption IDs before calling the provider', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await translate({
      request: new Request('https://app.test/api/ai/translate-podcast', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sentences: [line(0), line(0)] }),
      }),
      env: { LING_API_KEY: 'test-secret', ASSETS: { fetch } }, waitUntil: () => {},
    })
    expect(result.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses the preset model, server-only auth and disables reasoning', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply([{ i: 0, zh: '第一句。' }]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await translatePodcastSentences({ LING_API_KEY: 'test-secret' }, [line(0)])
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.ant-ling.com/v1/chat/completions')
    const init = fetchMock.mock.calls[0][1]
    expect(init.headers.Authorization).toBe('Bearer test-secret')
    expect(JSON.parse(init.body)).toMatchObject({ model: LING_MODEL, thinking: { type: 'disabled' }, stream: false })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(result).toMatchObject({ translationProvider: LING_MODEL, sentences: [{ ...line(0), zh: '第一句。' }] })
    expect(JSON.stringify(result)).not.toContain('test-secret')
  })

  it('aligns reordered rows by ID and repairs only missing Chinese rows', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply([{ i: 2, zh: '第三句。' }, { i: 0, zh: '第一句。' }, { i: 1, zh: 'untranslated' }, { i: 99, zh: '多余句。' }]))
      .mockResolvedValueOnce(reply([{ i: 1, zh: '第二句。' }]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await translatePodcastSentences({ LING_API_KEY: 'test-secret' }, [line(0), line(1), line(2)])
    expect(result.sentences.map(s => s.zh)).toEqual(['第一句。', '第二句。', '第三句。'])
    const retry = JSON.parse(JSON.parse(fetchMock.mock.calls[1][1].body).messages[1].content)
    expect(retry.sentences).toEqual([{ i: 1, en: line(1).en }])
  })

  it('falls back immediately on provider failure without leaking its error body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private upstream test-secret', { status: 401 })))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const run = vi.fn().mockResolvedValue({ response: '{"translations":[{"i":0,"zh":"备用翻译。"}]}' })
    const result = await translatePodcastSentences({ LING_API_KEY: 'test-secret', AI: { run } }, [line(0)])
    expect(result.sentences[0].zh).toBe('备用翻译。')
    expect(result.translationProvider).toBe('workers-ai')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private upstream')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('test-secret')
  })

  it('returns a clean error when neither provider can produce complete Chinese', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('private test-secret')))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const run = vi.fn().mockResolvedValue({ response: '{"translations":[]}' })
    await expect(translatePodcastSentences({ LING_API_KEY: 'test-secret', AI: { run } }, [line(0)]))
      .rejects.toThrow('字幕翻译暂时未完成，请稍后重试')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reuses complete Ling batches from cache while keeping current timestamps', async () => {
    const entries = new Map<string, Response>()
    const cache = {
      match: vi.fn(async (key: Request) => entries.get(key.url)?.clone()),
      put: vi.fn(async (key: Request, value: Response) => { entries.set(key.url, value.clone()) }),
    }
    vi.stubGlobal('caches', { default: cache })
    const fetchMock = vi.fn().mockImplementation(async () => reply([{ i: 0, zh: '缓存翻译。' }]))
    vi.stubGlobal('fetch', fetchMock)
    const env = { LING_API_KEY: 'test-secret' }
    await translatePodcastSentences(env, [line(0)])
    const result = await translatePodcastSentences(env, [{ ...line(0), start: 5, end: 8 }])
    expect(result.sentences[0]).toMatchObject({ start: 5, end: 8, zh: '缓存翻译。' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(cache.put.mock.calls[0][1].headers.get('Cache-Control')).toBe('max-age=604800')
    await translatePodcastSentences(env, [{ ...line(0), en: 'Changed sentence.' }])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('translates every one of 121 recognized segments with at most two concurrent batches', async () => {
    const segments = Array.from({ length: 121 }, (_, i) => ({ start: i * 2, end: i * 2 + 2, text: line(i).en }))
    const run = vi.fn().mockResolvedValue({ segments })
    let active = 0
    let peak = 0
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      active++
      peak = Math.max(peak, active)
      const payload = JSON.parse(String(init.body))
      const sentences = JSON.parse(payload.messages[1].content).sentences as Array<{ i: number }>
      expect(sentences.length).toBeLessThanOrEqual(24)
      await new Promise(resolve => setTimeout(resolve, 0))
      active--
      return reply(sentences.map(({ i }) => ({ i, zh: `中文第${i}句。` })))
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await transcribe({
      request: new Request('https://app.test/api/ai/transcribe-podcast', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64: Buffer.alloc(2048).toString('base64') }),
      }),
      env: { LING_API_KEY: 'test-secret', GEMINI_API_KEY: 'unused', AI: { run }, ASSETS: { fetch } },
      waitUntil: () => {},
    })
    expect(result.status).toBe(200)
    const body = await result.json()
    expect(body.sentences).toHaveLength(121)
    expect(body.sentences[120]).toMatchObject({ ...line(120), zh: '中文第120句。' })
    expect(body.partialClip).toBe(false)
    expect(peak).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does not return reasoning or unstructured upstream data to callers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{
      message: { reasoning_content: 'private thoughts', content: '{"translations":[]}' },
    }] })))
    expect(await generateLingTranslation({ LING_API_KEY: 'test-secret' }, 'translate', 'Hello.'))
      .toBe('{"translations":[]}')
  })
})

it('rejects oversized direct translation requests before spending model quota', async () => {
 const fetchMock=vi.fn()
 vi.stubGlobal('fetch',fetchMock)
 const result=await translate({
  request:new Request('https://app.test/api/ai/translate-podcast',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sentences:Array.from({length:97},(_,i)=>line(i))})}),
  env:{LING_API_KEY:'test-secret',ASSETS:{fetch}},waitUntil:()=>{},
 })
 expect(result.status).toBe(413)
 expect(fetchMock).not.toHaveBeenCalled()
})

it('accepts compact translation maps while preserving nonzero sentence IDs', async () => {
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({choices:[{message:{content:'{"translations":{"13":"第二句。","12":"第一句。","99":"忽略这句。"}}'}}]})))
 const result=await translatePodcastSentences({LING_API_KEY:'test-secret'},[line(12),line(13)])
 expect(result.sentences.map(s=>({i:s.i,zh:s.zh}))).toEqual([{i:12,zh:'第一句。'},{i:13,zh:'第二句。'}])
})
