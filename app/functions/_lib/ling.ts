import type { CfEnv } from './cf-ai.ts'

// Public provider settings are built in. The credential only comes from a server secret.
export const LING_MODEL = 'Ling-3.1-flash'
const LING_ENDPOINT = 'https://api.ant-ling.com/v1/chat/completions'

export async function generateLingTranslation(
  env: Pick<CfEnv, 'LING_API_KEY'>,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  if (!env.LING_API_KEY) return ''
  try {
    const response = await fetch(LING_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LING_API_KEY}` },
      signal: AbortSignal.timeout(75_000),
      body: JSON.stringify({
        model: LING_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        thinking: { type: 'disabled' },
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
