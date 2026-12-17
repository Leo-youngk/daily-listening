// @vitest-environment node
import { describe, expect, it } from 'vitest'

interface GateConfig { rps: number; initial: number; min: number; max: number; urgentReserve: number; leaseMs: number }
interface AcquireResult { ok: boolean; lease?: string; reason?: string; inflight: number; limit: number }
interface Gate {
  acquireWait(key: string, config: GateConfig, priority: number, maxWaitMs: number, owner?: string): Promise<AcquireResult>
  release(key: string, config: GateConfig, lease: string, outcome: 'ok' | 'rate_limit' | 'error', detail?: object): void
  snapshot(): Record<string, { waiting: number; inflight: number }>
}

// Loaded by path at runtime: the gate's own types depend on the Workers runtime declarations.
const gateModule = '../engine/src/gate.ts'

async function makeGate(): Promise<Gate> {
  const { ProviderGate } = await import(/* @vite-ignore */ gateModule) as { ProviderGate: new (ctx: unknown, env: unknown) => Gate }
  const kv = new Map<string, unknown>()
  return new ProviderGate({ storage: { kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => { kv.set(k, v) } } } }, {})
}

const config: GateConfig = { rps: 100, initial: 2, min: 1, max: 4, urgentReserve: 0, leaseMs: 60_000 }
const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

describe('ProviderGate wait queue', () => {
  it('holds callers inside the gate and serves them when a slot is released', async () => {
    const gate = await makeGate()
    const a = await gate.acquireWait('ling', config, 3, 5_000)
    const b = await gate.acquireWait('ling', config, 3, 5_000)
    expect(a.ok && b.ok).toBe(true)
    const c = gate.acquireWait('ling', config, 3, 5_000)
    await tick()
    expect(gate.snapshot().ling).toMatchObject({ waiting: 1, inflight: 2 })
    gate.release('ling', config, a.lease!, 'ok')
    expect((await c).ok).toBe(true)
    expect(gate.snapshot().ling).toMatchObject({ waiting: 0, inflight: 2 })
  })

  it('serves urgent work before background work that has waited longer', async () => {
    const gate = await makeGate()
    const a = await gate.acquireWait('ling', config, 3, 5_000)
    const b = await gate.acquireWait('ling', config, 3, 5_000)
    const order: string[] = []
    const background = gate.acquireWait('ling', config, 3, 5_000).then(r => { order.push('background'); return r })
    await tick()
    const urgent = gate.acquireWait('ling', config, 0, 5_000).then(r => { order.push('urgent'); return r })
    await tick()
    gate.release('ling', config, a.lease!, 'ok')
    expect((await urgent).ok).toBe(true)
    expect(order).toEqual(['urgent'])
    gate.release('ling', config, b.lease!, 'ok')
    expect((await background).ok).toBe(true)
    expect(order).toEqual(['urgent', 'background'])
  })

  it('gives up at the deadline and reports why', async () => {
    const gate = await makeGate()
    await gate.acquireWait('ling', config, 3, 5_000)
    await gate.acquireWait('ling', config, 3, 5_000)
    const started = Date.now()
    const result = await gate.acquireWait('ling', config, 3, 80)
    expect(result).toMatchObject({ ok: false, reason: 'inflight' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(70)
    expect(gate.snapshot().ling.waiting).toBe(0)
  })

  it('gives a free slot to the episode holding the fewest slots, not to the one that queued first', async () => {
    const gate = await makeGate()
    const a1 = await gate.acquireWait('ling', config, 3, 5_000, 'long')
    await gate.acquireWait('ling', config, 3, 5_000, 'long')
    const order: string[] = []
    // The long episode queues several more batches before the short episode asks once.
    const longMore = [1, 2, 3].map(k => gate.acquireWait('ling', config, 3, 2_000, 'long').then(r => { if (r.ok) order.push(`long${k}`); return r }))
    await tick()
    const short = gate.acquireWait('ling', config, 3, 2_000, 'short').then(r => { if (r.ok) order.push('short'); return r })
    await tick()
    gate.release('ling', config, a1.lease!, 'ok')
    expect((await short).ok).toBe(true)
    expect(order).toEqual(['short'])
    await Promise.all(longMore)
  })

  it('keeps providers independent', async () => {
    const gate = await makeGate()
    await gate.acquireWait('ling', config, 3, 5_000)
    await gate.acquireWait('ling', config, 3, 5_000)
    const blocked = gate.acquireWait('ling', config, 3, 2_000)
    const other = await gate.acquireWait('whisper', config, 3, 2_000)
    expect(other.ok).toBe(true)
    expect(gate.snapshot().ling.waiting).toBe(1)
    void blocked
  })
})
