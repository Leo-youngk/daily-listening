import type { Env } from './env.ts'
import { num } from './env.ts'
import type { GateConfig } from './gate.ts'
import type { ProviderSpec } from './lib/providers.ts'

export const LING_BASE = 'https://api.ant-ling.com/v1'
export const DEFAULT_MODEL = 'Ling-3.1-flash'
export const DEFAULT_FALLBACK = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'

export function primaryProvider(env: Env): ProviderSpec | null {
  const model = env.TRANSLATION_MODEL?.trim() || DEFAULT_MODEL
  if (env.LING_API_KEY?.trim()) {
    return { kind: 'openai', gate: 'ling', model, baseUrl: env.LING_BASE_URL?.trim() || LING_BASE, apiKey: env.LING_API_KEY.trim(), disableThinking: true }
  }
  return null
}

export function fallbackProvider(env: Env): ProviderSpec | null {
  if (!env.AI) return null
  return { kind: 'workers-ai', gate: 'workers-ai', model: env.FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK, ai: env.AI }
}

export function gateConfig(env: Env, gate: string): GateConfig {
  if (gate === 'ling') {
    return {
      rps: num(env.LING_RPS, 2, 0.2, 50),
      initial: num(env.LING_START_INFLIGHT, 12, 1, 64),
      min: 3,
      max: num(env.LING_MAX_INFLIGHT, 20, 1, 64),
      urgentReserve: 2,
      leaseMs: 150_000,
    }
  }
  // Apify Free allows 5 concurrent runs account-wide; keep one in reserve.
  if (gate === 'apify') return { rps: 2, initial: 4, min: 4, max: 4, urgentReserve: 0, leaseMs: 300_000 }
  if (gate === 'whisper') return { rps: 4, initial: 3, min: 1, max: 6, urgentReserve: 1, leaseMs: 180_000 }
  // Workers AI text models: 300 requests/minute account limit.
  return { rps: 4, initial: 4, min: 1, max: 8, urgentReserve: 1, leaseMs: 150_000 }
}

export const PRICE = {
  // USD per million tokens, used only for cost accounting.
  ling: { input: 0.3, output: 0.9 },
  'workers-ai': { input: 0.293, output: 2.253 },
}

export function budgets(env: Env) {
  return {
    apifyRunUsd: num(env.APIFY_MAX_RUN_COST, 0.02, 0.005, 1),
    apifyMonthUsd: num(env.APIFY_MONTHLY_BUDGET, 4, 0, 1000),
    tokensPerDay: num(env.AI_DAILY_TOKEN_BUDGET, 12_000_000, 0, 1e10),
    fallbackCharsPerDay: num(env.FALLBACK_DAILY_CHAR_BUDGET, 25_000, 0, 1e9),
    asrSecondsPerDay: num(env.ASR_DAILY_SECONDS, 8_000, 0, 1e7),
    episodeUsd: num(env.EPISODE_MAX_COST_USD, 1, 0.01, 100),
    episodesPerDay: num(env.DAILY_MAX_EPISODES, 80, 1, 10_000),
  }
}

export function apifyActors(env: Env): string[] {
  return [
    env.APIFY_PRIMARY_ACTOR_ID?.trim() || 'zinin~youtube-transcript-scraper',
    env.APIFY_FALLBACK_ACTOR_ID?.trim() || 'codespace~youtube-transcript-scraper',
  ].filter((id, k, all) => id && all.indexOf(id) === k)
}

export const today = () => new Date().toISOString().slice(0, 10)
/** Workers AI daily allocations reset at 00:00 UTC; resume a few minutes after. */
export const afterDailyReset = (now = Date.now()) => {
  const next = new Date(now)
  next.setUTCHours(24, 5, 0, 0)
  return next.getTime()
}
export const month = () => new Date().toISOString().slice(0, 7)
