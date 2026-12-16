// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import type { CfEnv } from '../functions/_lib/cf-ai'
import { getAiProfileStatus } from '../functions/_lib/ai-profile'
import { AI_PROFILE_HEADER, DEFAULT_AI_MODEL, OFFICIAL_LING_BASE } from '../shared/ai-profile'
import { onRequestPost as translate } from '../functions/api/ai/translate-podcast'
import { onRequestPost as explain } from '../functions/api/ai/explain-sentence'
import { onRequestPost as extract } from '../functions/api/ai/extract-vocab'

const env = (more: Partial<CfEnv> = {}): CfEnv => ({
  LING_API_KEY: 'fake-test-key',
  ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  ...more,
})
const ctx = (body: unknown, profile?: string, more?: Partial<CfEnv>) => ({
  request: new Request('https://daily.test/api/ai/translate-podcast', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(profile ? { [AI_PROFILE_HEADER]: profile } : {}) },
    body: JSON.stringify(body),
  }),
  env: env(more),
  waitUntil: vi.fn(),
})
const line = { i: 0, start: 53, end: 56.5, en: 'The weather is good.' }
const translation = { sentences: [line], cacheable: false }
const response = (text: string) => Response.json({ choices: [{ message: { content: text } }] })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('uses the selected profile in the actual subtitle route and keeps the legacy profile unchanged', async () => {
  const urls: string[] = []
  const models: string[] = []
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    urls.push(url)
    const body = JSON.parse(String(init.body))
    models.push(body.model)
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fake-test-key')
    return Response.json({ model: body.model, choices: [{ message: { content: '{"translations":{"0":"天气不错。"}}' } }] })
  })
  vi.stubGlobal('fetch', mock)
  for (const [profile, model] of [['default', DEFAULT_AI_MODEL], ['ling:Ling-3.2-flash', 'Ling-3.2-flash'], ['legacy', 'Ling-3.1-flash']]) {
    const out = await translate(ctx({ ...translation, stream: true }, profile))
    const events = await out.text()
    expect(out.status).toBe(200)
    expect(events).toContain('天气不错。')
    expect(events).toContain(`"model":"${model}"`)
    expect(events).toContain(`"providerReportedModel":"${model}"`)
    expect(events).not.toContain('fake-test-key')
  }
  expect(models).toEqual([DEFAULT_AI_MODEL, 'Ling-3.2-flash', 'Ling-3.1-flash'])
  expect(urls).toEqual(Array(3).fill(OFFICIAL_LING_BASE + '/chat/completions'))
})

it('does not forward secrets to arbitrary URLs or silently downgrade an explicitly chosen official model', async () => {
  const mock = vi.fn(async () => new Response('secret stuff', { status: 401 }))
  const workers = vi.fn()
  vi.stubGlobal('fetch', mock)
  const customLegacy = { TRANSLATION_API_BASE_URL: 'https://private-provider.test/v1', TRANSLATION_PROVIDER: 'openai-compatible' }
  expect(getAiProfileStatus(env(customLegacy)).officialAvailable).toBe(false)
  const disabled = await translate(ctx(translation, 'ling:Ling-3.2-air', customLegacy))
  expect(disabled.status).toBe(409)
  const invalid = await translate(ctx({ ...translation, endpoint: 'https://private-provider.test' }, 'ling:my-other-model'))
  expect(invalid.status).toBe(400)
  expect(mock).not.toHaveBeenCalled()
  const result = await translate(ctx({ ...translation, stream: true }, 'ling:Ling-3.2-air', { AI: { run: workers } }))
  expect(await result.text()).toMatch(/百灵官方认证失败/)
  expect(mock).toHaveBeenCalledTimes(1)
  expect(workers).not.toHaveBeenCalled()
})

it('accepts an administrator-enabled model ID, but keeps the official endpoint and separate key', async () => {
  const mock = vi.fn(async (_url: string, _init: RequestInit) => response('{"translations":{"0":"天气不错。"}}'))
  vi.stubGlobal('fetch', mock)
  const more = {
    TRANSLATION_API_BASE_URL: 'https://legacy-provider.test/v1',
    LING_OFFICIAL_API_KEY: 'dedicated-key',
    LING_OFFICIAL_MODELS: 'Ling-Next-Air',
  }
  const result = await translate(ctx(translation, 'ling:Ling-Next-Air', more))
  expect(await result.json()).toMatchObject({ translationProvider: 'Ling-Next-Air' })
  expect(mock.mock.calls[0][0]).toBe(OFFICIAL_LING_BASE + '/chat/completions')
  expect(new Headers(mock.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer dedicated-key')
  expect(JSON.stringify(getAiProfileStatus(env(more)))).not.toContain('dedicated-key')
})

it('routes sentence explanations and vocabulary to the same model and does not use legacy Gemini', async () => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.max_tokens === 1200) return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: '[TRANSLATION]天气不错。\n[BACKBONE]天气好。' } }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
    return response('{"items":[{"term":"weather","meaning":"天气"}]}')
  })
  vi.stubGlobal('fetch', fetcher)
  const more = { GEMINI_API_KEY: 'legacy-test-key' }
  const out = await explain(ctx({ sentence: line.en, stream: true }, 'ling:Ling-3.2-flash', more))
  expect(await out.text()).toContain('天气不错。')
  const items = await extract(ctx({ text: line.en.repeat(5) }, 'ling:Ling-3.2-flash', more))
  expect(await items.json()).toMatchObject({ items: [{ meaning: '天气' }] })
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(OFFICIAL_LING_BASE + '/chat/completions'))
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)).model)).toEqual(['Ling-3.2-flash', 'Ling-3.2-flash'])
})
