/**
 * LLM transport for the engine: OpenAI-compatible streaming (Ling official API)
 * and Workers AI through the AI binding. Credentials stay server-side and
 * upstream error bodies are never logged.
 */
import { parseRetryAfterMs } from '../../../functions/_lib/translation-provider.ts'

export interface AiBinding {
  run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>
}

export type ProviderSpec =
  | { kind: 'openai'; gate: string; model: string; baseUrl: string; apiKey: string; disableThinking?: boolean }
  | { kind: 'workers-ai'; gate: string; model: string; ai: AiBinding }

export type ProviderErrorCode = 'rate_limit' | 'auth' | 'quota' | 'bad_request' | 'upstream' | 'timeout' | 'network' | 'aborted'

export class ProviderError extends Error {
  code: ProviderErrorCode
  status?: number
  retryAfterMs?: number
  constructor(code: ProviderErrorCode, message: string, status?: number, retryAfterMs?: number) {
    super(message)
    this.code = code
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
  get retryable(): boolean {
    return this.code === 'rate_limit' || this.code === 'upstream' || this.code === 'timeout' || this.code === 'network'
  }
}

export interface ChatResult {
  text: string
  finishReason: string | null
  promptTokens: number
  completionTokens: number
  /** Provider-reported cost in USD when available (Ling returns usage.cost). */
  costUsd: number | null
  firstTokenMs: number | null
  totalMs: number
}

function classifyStatus(status: number, retryAfter: string | null): ProviderError {
  if (status === 429) return new ProviderError('rate_limit', 'provider_rate_limited', status, parseRetryAfterMs(retryAfter))
  if (status === 402) return new ProviderError('quota', 'provider_quota', status)
  if (status === 401 || status === 403) return new ProviderError('auth', 'provider_auth', status)
  if (status === 400 || status === 404 || status === 413 || status === 422) return new ProviderError('bad_request', 'provider_rejected', status)
  return new ProviderError('upstream', 'provider_unavailable', status)
}

async function readSse(body: ReadableStream<Uint8Array>, onDelta: (text: string) => void, idleMs: number, signal: AbortSignal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finishReason: string | null = null
  let usage: { prompt_tokens?: number; completion_tokens?: number; cost?: number } | undefined
  let first: number | null = null
  const started = Date.now()
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('timeout', 'stream_idle')), idleMs)
        }),
      ]).finally(() => clearTimeout(timer))
      if (signal.aborted) throw new ProviderError('aborted', 'aborted')
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        nl = buffer.indexOf('\n')
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const parsed = JSON.parse(data) as {
            response?: string
            choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>
            usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number }
          }
          const delta = parsed.choices?.[0]?.delta?.content ?? parsed.response
          if (typeof delta === 'string' && delta) {
            if (first === null) first = Date.now() - started
            onDelta(delta)
          }
          const reason = parsed.choices?.[0]?.finish_reason
          if (reason) finishReason = reason
          if (parsed.usage) usage = parsed.usage
        } catch { /* ignore keep-alive or partial frames */ }
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
  return { finishReason, usage, first }
}

export async function chatStream(
  spec: ProviderSpec,
  system: string,
  user: string,
  options: { maxTokens: number; signal: AbortSignal; timeoutMs?: number; idleMs?: number; onDelta: (text: string) => void },
): Promise<ChatResult> {
  const started = Date.now()
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 90_000)
  const signal = AbortSignal.any([options.signal, timeout])
  let text = ''
  const onDelta = (delta: string) => {
    text += delta
    options.onDelta(delta)
  }
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }]

  if (spec.kind === 'workers-ai') {
    let stream: unknown
    try {
      stream = await spec.ai.run(spec.model, { messages, max_tokens: options.maxTokens, temperature: 0.1, stream: true })
    } catch (error) {
      const message = String((error as Error)?.message ?? '')
      if (/3036|daily free allocation|neurons/i.test(message)) throw new ProviderError('quota', 'workers_ai_quota')
      if (/3040|capacity|429|rate/i.test(message)) throw new ProviderError('rate_limit', 'workers_ai_busy', 429, 5_000)
      throw new ProviderError('upstream', 'workers_ai_error')
    }
    if (!(stream instanceof ReadableStream)) throw new ProviderError('upstream', 'workers_ai_no_stream')
    const { finishReason, usage, first } = await readSse(stream as ReadableStream<Uint8Array>, onDelta, options.idleMs ?? 30_000, signal)
    return {
      text, finishReason, promptTokens: usage?.prompt_tokens ?? 0, completionTokens: usage?.completion_tokens ?? 0,
      costUsd: typeof usage?.cost === 'number' ? usage.cost : null, firstTokenMs: first, totalMs: Date.now() - started,
    }
  }

  const body: Record<string, unknown> = {
    model: spec.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.1,
    max_tokens: options.maxTokens,
  }
  if (spec.disableThinking) body.thinking = { type: 'disabled' }
  const url = `${spec.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${spec.apiKey}`,
  }
  let response: Response
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' })
  } catch {
    if (options.signal.aborted) throw new ProviderError('aborted', 'aborted')
    throw new ProviderError(timeout.aborted ? 'timeout' : 'network', 'provider_unreachable')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw classifyStatus(response.status, response.headers.get('retry-after'))
  }
  if (!response.body) throw new ProviderError('upstream', 'empty_body')
  try {
    const { finishReason, usage, first } = await readSse(response.body, onDelta, options.idleMs ?? 25_000, signal)
    return {
      text, finishReason, promptTokens: usage?.prompt_tokens ?? 0, completionTokens: usage?.completion_tokens ?? 0,
      costUsd: typeof usage?.cost === 'number' ? usage.cost : null, firstTokenMs: first, totalMs: Date.now() - started,
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (options.signal.aborted) throw new ProviderError('aborted', 'aborted')
    throw new ProviderError(timeout.aborted ? 'timeout' : 'network', 'stream_broken')
  }
}

export function estimateTokens(text: string): number {
  // English ≈ 4 chars/token; CJK ≈ 1 token/char. Good enough for budgeting.
  const cjk = (text.match(/\p{Script=Han}/gu) ?? []).length
  return Math.ceil((text.length - cjk) / 4 + cjk)
}
