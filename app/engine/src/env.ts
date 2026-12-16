import type { AiBinding } from './lib/providers.ts'

export interface LaneMessage {
  episodeId: string
  lane: string
}

export interface Env {
  EPISODES: DurableObjectNamespace<import('./episode.ts').EpisodeEngine>
  GATE: DurableObjectNamespace<import('./gate.ts').ProviderGate>
  DB: D1Database
  STORE: R2Bucket
  LANES: Queue<LaneMessage>
  AI: AiBinding

  // Secrets (wrangler secret put). Never logged, never returned.
  APIFY_API_TOKEN?: string
  APIFY_WEBHOOK_SECRET?: string
  LING_API_KEY?: string
  ADMIN_TOKEN?: string

  // Plain configuration (wrangler vars).
  PUBLIC_URL?: string
  LING_BASE_URL?: string
  TRANSLATION_MODEL?: string
  FALLBACK_MODEL?: string
  LING_RPS?: string
  LING_MAX_INFLIGHT?: string
  LING_START_INFLIGHT?: string
  APIFY_PRIMARY_ACTOR_ID?: string
  APIFY_FALLBACK_ACTOR_ID?: string
  APIFY_MAX_RUN_COST?: string
  APIFY_MONTHLY_BUDGET?: string
  AI_DAILY_TOKEN_BUDGET?: string
  FALLBACK_DAILY_CHAR_BUDGET?: string
  ASR_DAILY_SECONDS?: string
  EPISODE_MAX_COST_USD?: string
  DAILY_MAX_EPISODES?: string
  BACKGROUND_BATCH_CHARS?: string
  LANE_CONCURRENCY?: string
  MAX_LANES?: string
}

export function num(value: string | undefined, fallback: number, min = -Infinity, max = Infinity): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}
