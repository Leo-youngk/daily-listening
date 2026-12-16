/**
 * Global provider quota and budget gate (one Durable Object instance).
 *
 * Separates the three limits that are easy to confuse:
 *  - request START rate (token bucket, e.g. Ling's 2 requests/second),
 *  - IN-FLIGHT requests (adaptive AIMD limit, shared by every episode/lane/device),
 *  - spend budgets (tokens per day, Apify USD per month, ASR seconds per day).
 * Urgent work (P0/P1) keeps reserved in-flight capacity.
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env.ts'

export interface GateConfig {
  rps: number
  initial: number
  min: number
  max: number
  /** In-flight slots background work may not use. */
  urgentReserve: number
  leaseMs: number
}

export type GateOutcome = 'ok' | 'rate_limit' | 'error' | 'timeout' | 'cancelled'

interface Lease {
  expires: number
  priority: number
  started: number
}

interface GateState {
  config: GateConfig
  limit: number
  leases: Map<string, Lease>
  tokens: number
  refilledAt: number
  cooldownUntil: number
  okStreak: number
  /** EWMA of ms per 1k input characters. */
  latency: number
  baseline: number
  lastDecrease: number
  urgentDeniedAt: number
  stats: { acquired: number; denied: number; ok: number; rateLimited: number; errors: number; timeouts: number; peakInflight: number }
}

export interface AcquireResult {
  ok: boolean
  lease?: string
  waitMs?: number
  limit: number
  inflight: number
  reason?: 'cooldown' | 'rate' | 'inflight' | 'reserved'
}

export class ProviderGate extends DurableObject<Env> {
  private readonly gates = new Map<string, GateState>()

  private gate(key: string, config: GateConfig): GateState {
    let state = this.gates.get(key)
    if (!state) {
      const saved = this.ctx.storage.kv.get<number>(`limit:${key}`)
      state = {
        config,
        limit: Math.min(config.max, Math.max(config.min, saved ?? config.initial)),
        leases: new Map(),
        tokens: config.rps,
        refilledAt: Date.now(),
        cooldownUntil: 0,
        okStreak: 0,
        latency: 0,
        baseline: 0,
        lastDecrease: 0,
        urgentDeniedAt: 0,
        stats: { acquired: 0, denied: 0, ok: 0, rateLimited: 0, errors: 0, timeouts: 0, peakInflight: 0 },
      }
      this.gates.set(key, state)
    } else {
      state.config = config
      state.limit = Math.min(config.max, Math.max(config.min, state.limit))
    }
    return state
  }

  private setLimit(key: string, state: GateState, limit: number) {
    const next = Math.min(state.config.max, Math.max(state.config.min, Math.round(limit)))
    if (next !== state.limit) {
      state.limit = next
      this.ctx.storage.kv.put(`limit:${key}`, next)
    }
  }

  acquire(key: string, config: GateConfig, priority: number): AcquireResult {
    const state = this.gate(key, config)
    const now = Date.now()
    for (const [id, lease] of state.leases) if (lease.expires < now) state.leases.delete(id)
    const inflight = state.leases.size
    const urgent = priority <= 1
    const deny = (waitMs: number, reason: AcquireResult['reason']): AcquireResult => {
      state.stats.denied++
      if (urgent) state.urgentDeniedAt = now
      return { ok: false, waitMs: Math.max(50, Math.round(waitMs)), limit: state.limit, inflight, reason }
    }
    if (state.cooldownUntil > now && !(urgent && state.cooldownUntil - now < 1_500)) {
      return deny(state.cooldownUntil - now, 'cooldown')
    }
    const usable = urgent ? state.limit : Math.max(1, state.limit - state.config.urgentReserve)
    if (inflight >= usable) return deny(400, inflight >= state.limit ? 'inflight' : 'reserved')
    // Background yields for a moment after an urgent request was turned away.
    if (!urgent && now - state.urgentDeniedAt < 1_000) return deny(300, 'reserved')
    const elapsed = (now - state.refilledAt) / 1000
    state.tokens = Math.min(Math.max(1, state.config.rps), state.tokens + elapsed * state.config.rps)
    state.refilledAt = now
    if (state.tokens < 1) return deny((1 - state.tokens) / state.config.rps * 1000, 'rate')
    state.tokens -= 1
    const id = crypto.randomUUID()
    state.leases.set(id, { expires: now + state.config.leaseMs, priority, started: now })
    state.stats.acquired++
    state.stats.peakInflight = Math.max(state.stats.peakInflight, state.leases.size)
    return { ok: true, lease: id, limit: state.limit, inflight: state.leases.size }
  }

  release(key: string, config: GateConfig, lease: string, outcome: GateOutcome, detail: { ms?: number; chars?: number; retryAfterMs?: number } = {}): void {
    const state = this.gate(key, config)
    const known = state.leases.delete(lease)
    const now = Date.now()
    if (outcome === 'ok') {
      state.stats.ok++
      if (detail.ms && detail.chars && detail.chars > 200) {
        const perK = detail.ms / (detail.chars / 1000)
        state.latency = state.latency ? state.latency * 0.8 + perK * 0.2 : perK
        state.baseline = state.baseline ? Math.min(state.baseline * 1.01, Math.max(state.baseline * 0.99, perK)) : perK
      }
      state.okStreak++
      const degraded = state.baseline > 0 && state.latency > state.baseline * 2.2
      if (degraded && now - state.lastDecrease > 15_000) {
        state.lastDecrease = now
        this.setLimit(key, state, state.limit - 1)
        state.okStreak = 0
      } else if (!degraded && state.okStreak >= Math.max(3, state.limit) && known) {
        this.setLimit(key, state, state.limit + 1)
        state.okStreak = 0
      }
      return
    }
    if (outcome === 'cancelled') return
    state.okStreak = 0
    if (outcome === 'rate_limit') {
      state.stats.rateLimited++
      state.cooldownUntil = Math.max(state.cooldownUntil, now + Math.min(60_000, Math.max(1_000, detail.retryAfterMs ?? 2_000)))
      if (now - state.lastDecrease > 2_000) {
        state.lastDecrease = now
        this.setLimit(key, state, Math.floor(state.limit * 0.75))
      }
    } else {
      if (outcome === 'timeout') state.stats.timeouts++
      else state.stats.errors++
      if (now - state.lastDecrease > 5_000) {
        state.lastDecrease = now
        this.setLimit(key, state, state.limit - 1)
      }
    }
  }

  /** Atomically reserve spend against a budget scope; returns false when it would exceed the limit. */
  reserve(scope: string, amount: number, limit: number): { ok: boolean; used: number; limit: number } {
    const used = this.ctx.storage.kv.get<number>(`budget:${scope}`) ?? 0
    if (limit > 0 && used + amount > limit) return { ok: false, used, limit }
    this.ctx.storage.kv.put(`budget:${scope}`, used + amount)
    return { ok: true, used: used + amount, limit }
  }

  /** Adjust a previous reservation with the actual amount (can be negative). */
  adjust(scope: string, delta: number): number {
    const used = Math.max(0, (this.ctx.storage.kv.get<number>(`budget:${scope}`) ?? 0) + delta)
    this.ctx.storage.kv.put(`budget:${scope}`, used)
    return used
  }

  budget(scope: string): number {
    return this.ctx.storage.kv.get<number>(`budget:${scope}`) ?? 0
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    const now = Date.now()
    for (const [key, state] of this.gates) {
      out[key] = {
        limit: state.limit,
        inflight: [...state.leases.values()].filter(l => l.expires >= now).length,
        cooldownMs: Math.max(0, state.cooldownUntil - now),
        msPer1kChars: Math.round(state.latency),
        baseline: Math.round(state.baseline),
        ...state.stats,
      }
    }
    return out
  }

  resetStats(): void {
    for (const state of this.gates.values()) {
      state.stats = { acquired: 0, denied: 0, ok: 0, rateLimited: 0, errors: 0, timeouts: 0, peakInflight: 0 }
    }
  }
}
