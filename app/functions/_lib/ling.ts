import type { CfEnv } from './cf-ai.ts'
import { DEFAULT_LING_MODEL, resolveTranslationProviderConfig } from './translation-provider.ts'

// Public provider settings have defaults and can be overridden by server env vars.
export const LING_MODEL = DEFAULT_LING_MODEL

export async function generateLingTranslation(
  env: Pick<
    CfEnv,
    'LING_API_KEY' | 'TRANSLATION_API_KEY' | 'TRANSLATION_API_BASE_URL' | 'TRANSLATION_MODEL' | 'TRANSLATION_TIMEOUT_MS'
  >,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
): Promise<string> {
  const config = resolveTranslationProviderConfig(env)
  if (!config.apiKey) return ''
  const endpoint = config.baseUrl.endsWith('/chat/completions')
    ? config.baseUrl
    : `${config.baseUrl}/chat/completions`
  const timeout = AbortSignal.timeout(Math.max(config.timeoutMs, 75_000))
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      redirect: 'error',
      signal: combinedSignal,
      body: JSON.stringify({
        model: config.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        ...(config.provider === 'ling' ? { thinking: { type: 'disabled' } } : {}),
        stream: false,
        temperature: 0.1,
        max_tokens: Math.min(4096, Math.max(1024, Math.ceil(userPrompt.length * 0.65) + 512)),
        response_format: { type: 'json_object' },
      }),
    })
    if (!response.ok) {
      // Never forward upstream bodies, request objects or credentials to clients/logs.
      console.warn('Ling translation returned HTTP error', response.status)
      return ''
    }
    const data = await response.json() as {
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }>
    }
    const text = data.choices?.[0]?.message?.content
    return typeof text === 'string' ? text.trim() : ''
  } catch {
    console.warn('Ling translation could not complete')
    return ''
  }
}
