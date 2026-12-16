import {
  AI_PROFILE_HEADER, DEFAULT_AI_MODEL, DEFAULT_OFFICIAL_MODELS, OFFICIAL_LING_BASE, isModelId, parseAiProfile,
} from '../../shared/ai-profile.ts'
import type { AiProfileStatus } from '../../shared/ai-profile.ts'
import type { CfEnv } from './cf-ai.ts'
import { CF_TEXT_MODEL, jsonResp } from './cf-ai.ts'
import { resolveTranslationProviderConfig, parseRetryAfterMs } from './translation-provider.ts'

export type SelectedAiProfile = { kind: 'legacy' } | { kind: 'ling'; model: string; apiKey: string }

function officialKey(env: CfEnv): string {
  const dedicated = env.LING_OFFICIAL_API_KEY?.trim()
  if (dedicated) return dedicated
  // Older deployments already using the official API can keep their current secret.
  // If the legacy credential is bound to a different host/provider, don't repurpose it.
  const existingBase = env.TRANSLATION_API_BASE_URL?.trim().replace(/\/+$/, '')
  const existingProvider = env.TRANSLATION_PROVIDER?.trim().toLowerCase()
  if ((existingBase && existingBase !== OFFICIAL_LING_BASE && existingBase !== `${OFFICIAL_LING_BASE}/chat/completions`)
      || (existingProvider && existingProvider !== 'ling')) return ''
  return (env.TRANSLATION_API_KEY || env.LING_API_KEY || '').trim()
}

function availableModels(env: CfEnv): string[] {
  return [...new Set([...DEFAULT_OFFICIAL_MODELS, ...(env.LING_OFFICIAL_MODELS || '').split(',').map(id => id.trim()).filter(isModelId)])]
}

export function getAiProfileStatus(env: CfEnv): AiProfileStatus {
  const legacy = resolveTranslationProviderConfig(env)
  const legacyModel = legacy.provider === 'workers-ai' ? CF_TEXT_MODEL : legacy.model
  return {
    officialAvailable: Boolean(officialKey(env)),
    legacyTranslationModel: /^@?[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/.test(legacyModel) ? legacyModel : '原有模型',
    models: availableModels(env),
  }
}

export function selectAiProfile(request: Request, env: CfEnv): SelectedAiProfile | Response {
  // Older clients have no selector; don't change their request contract during PWA upgrades.
  const route = parseAiProfile(request.headers.get(AI_PROFILE_HEADER) ?? 'legacy')
  if (!route) return jsonResp({ error: '不支持的 AI 配置' }, 400)
  if (route === 'legacy') return { kind: 'legacy' }
  const model = route === 'default' ? DEFAULT_AI_MODEL : route.slice(5)
  if (!availableModels(env).includes(model)) return jsonResp({ error: '此模型未在官方服务中启用，请在「我的 → AI 模型」切换' }, 400)
  const apiKey = officialKey(env)
  if (!apiKey) {
    if (route === 'default') return { kind: 'legacy' }
    return jsonResp({ error: '服务器尚未配置百灵官方密钥，请先使用原有配置' }, 409)
  }
  return { kind: 'ling', model, apiKey }
}

export function selectTranslationEnv(env: CfEnv, profile: SelectedAiProfile): CfEnv {
  if (profile.kind === 'legacy') return env
  return {
    ...env,
    AI: undefined, // Explicit provider choices never fall through to a different model.
    GEMINI_API_KEY: undefined,
    LING_API_KEY: undefined,
    TRANSLATION_API_KEY: profile.apiKey,
    TRANSLATION_PROVIDER: 'ling',
    TRANSLATION_MODEL: profile.model,
    TRANSLATION_API_BASE_URL: OFFICIAL_LING_BASE,
    TRANSLATION_STREAMING: 'true',
    TRANSLATION_FIXED_PROVIDER: true,
  }
}

export class AiProfileError extends Error {
  status: number
  retryAfter: string | undefined
  constructor(message: string, status: number, retryAfter?: string) {
    super(message)
    this.status = status
    this.retryAfter = retryAfter
  }
}

export function aiProfileErrorResponse(error: unknown, fallback: string): Response {
  if (!(error instanceof AiProfileError)) return jsonResp({ error: fallback }, 502)
  const response = jsonResp({ error: error.message }, error.status)
  if (error.retryAfter) response.headers.set('Retry-After', error.retryAfter)
  return response
}

export function officialAiHttpError(status: number, retryAfter?: string | null): AiProfileError {
  if (status === 429 || status === 402) return new AiProfileError(
    status === 429 ? '百灵官方服务限流或额度不足，请稍后再试' : '百灵官方账户额度不足，请检查余额',
    status, status === 429 ? String(Math.ceil((parseRetryAfterMs(retryAfter ?? null) ?? 5000) / 1000)) : undefined,
  )
  if (status === 401 || status === 403) return new AiProfileError('百灵官方认证失败，请检查服务密钥或切换模型', 409)
  if (status === 400 || status === 404) return new AiProfileError('百灵官方拒绝了此模型请求，请在「我的 → AI 模型」切换后重试', 400)
  return new AiProfileError('百灵官方服务暂不可用，请稍后重试', 502)
}

export async function officialTextResponse(
  profile: Extract<SelectedAiProfile, { kind: 'ling' }>,
  system: string,
  user: string,
  options: { maxTokens: number; json?: boolean; signal?: AbortSignal; stream?: boolean },
): Promise<Response> {
  const timeout = AbortSignal.timeout(30_000)
  let response: Response
  try {
    response = await fetch(`${OFFICIAL_LING_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${profile.apiKey}` },
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      body: JSON.stringify({
        model: profile.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        stream: Boolean(options.stream),
        temperature: 0.1,
        max_tokens: options.maxTokens,
        thinking: { type: 'disabled' },
        ...(options.json ? { response_format: { type: 'json_object' } } : {}),
      }),
    })
  } catch {
    throw new AiProfileError(timeout.aborted ? '百灵官方请求超时，请稍后重试' : '无法连接百灵官方服务', 502)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw officialAiHttpError(response.status, response.headers.get('retry-after'))
  }
  return response
}

export function readCompatibleText(payload: unknown): string {
  const data = payload as { choices?: Array<{ message?: { content?: unknown }; delta?: { content?: unknown } }> } | null
  const choice = data?.choices?.[0]
  const text = choice?.message?.content ?? choice?.delta?.content
  return typeof text === 'string' ? text : ''
}

export async function generateOfficialText(
  ...args: Parameters<typeof officialTextResponse>
): Promise<string> {
  const response = await officialTextResponse(...args)
  const text = readCompatibleText(await response.json()).trim()
  if (!text) throw new AiProfileError('百灵官方没有返回有效内容，请稍后重试', 502)
  return text
}
