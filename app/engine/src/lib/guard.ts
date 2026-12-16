/**
 * Storage circuit breaker for one Durable Object instance.
 *
 * Free-plan Durable Object storage is metered per row for the whole account (5M rows read and
 * 100k rows written per day, shared with other apps). A loop that spins without waiting on a
 * provider can use that up in minutes and block every Durable Object on the account until the
 * daily reset. Real work waits seconds on the network between storage calls, so a burst far above
 * any real workload means a spin: the guard then refuses storage calls for a while, and the hold
 * grows fourfold each time it trips again.
 */
export class StorageGuardError extends Error {
  constructor() {
    super('storage_guard')
    this.name = 'StorageGuardError'
  }
}

export class StorageGuard {
  private readonly limitPerMinute: number
  private readonly baseHoldMs: number
  private readonly maxHoldMs: number
  private readonly now: () => number
  private windowStart = 0
  private count = 0
  trips = 0
  trippedUntil = 0

  constructor(options: { limitPerMinute: number; holdMs: number; maxHoldMs: number; now?: () => number }) {
    this.limitPerMinute = options.limitPerMinute
    this.baseHoldMs = options.holdMs
    this.maxHoldMs = options.maxHoldMs
    this.now = options.now ?? Date.now
  }

  get tripped(): boolean {
    return this.trippedUntil > this.now()
  }

  /** Count one storage call. Throws while the guard is tripped; returns true on the call that trips it. */
  check(): boolean {
    const t = this.now()
    if (this.trippedUntil > t) throw new StorageGuardError()
    if (t - this.windowStart >= 60_000) {
      this.windowStart = t
      this.count = 0
    }
    if (++this.count <= this.limitPerMinute) return false
    this.trips++
    this.trippedUntil = t + Math.min(this.maxHoldMs, this.baseHoldMs * 4 ** (this.trips - 1))
    this.count = 0
    this.windowStart = this.trippedUntil
    return true
  }
}
