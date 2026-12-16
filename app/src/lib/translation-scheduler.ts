/**
 * Predictive Subtitle TranslationScheduler & Independent Task Lifecycle Engine.
 *
 * Completely decoupled from Player.tsx mount/unmount lifecycle:
 * - Priority tiers (P0 -> P4) anchored on active playback position & user seeks
 * - Reserved urgent concurrency lane (P0/P1 never starved by low-priority P4 work)
 * - Dynamic Translation Buffer (60-120s ahead, adapting to playback rate, subtitle density,
 *   measured model speed, latency, and rate-limit pressure)
 * - Adaptive batching (tiny initial/urgent batches for fast TTFS, larger batches for buffer/background)
 * - True SSE streaming consumption with immediate per-sentence persistence via SubtitleTranslationStore
 * - Unified state machine: queued | running | partial | paused | retrying | completed | failed | cancelled
 * - Idempotent triggers, hideZh pause/resume, online/visibility recovery, 429 Retry-After,
 *   exponential backoff, provider circuit-breaker, and strict cross-episode isolation.
 */
import { aiRequestHeaders, AI_PROFILE_STORAGE, AI_PROFILE_CHANGE } from './ai-settings'
import type { Sentence } from './types'
import { sentenceAt } from './timeline'
import {
  computeSourceRevision,
  getCachedTranslationsSync,
  hydrateEpisodeTranslations,
  isEpisodeTombstoned,
  isValidTranslationText,
  saveSentenceTranslations,
} from './translation-store'

export type TranslationTaskStatus =
  | 'queued'
  | 'running'
  | 'partial'
  | 'paused'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type TranslationPriority = 'P0' | 'P1' | 'P2' | 'P3' | 'P4'

export interface TranslationTaskSnapshot {
  episodeId: string
  status: TranslationTaskStatus
  total: number
  completed: number
  pending: number
  inFlight: number
  error: string | null
  retryable: boolean
  updatedAt: number
  metrics: {
    firstSentenceMs: number | null
    firstFiveMs: number | null
    requestsSent: number
    cacheHits: number
    avgMsPerSentence: number
  }
}

export interface TranslationEpisodeInput {
  episodeId: string
  title: string
  sentences: Sentence[]
  currentTime?: number
  playbackRate?: number
  hideZh?: boolean
  cacheable?: boolean
  isCustom?: boolean
}

interface PersistedTaskState {
  episodeId: string
  title: string
  status: TranslationTaskStatus
  lastTime: number
  updatedAt: number
}

interface ActiveBatch {
  id: number
  episodeId: string
  priority: TranslationPriority
  sentenceIds: number[]
  controller: AbortController
  urgent: boolean
  startedAt: number
  headStartUntil: number
}

interface EpisodeTask {
  episodeId: string
  title: string
  sentences: Sentence[]
  sentenceById: Map<number, Sentence>
  indexById: Map<number, number>
  sourceRevision: string
  cacheable: boolean
  status: TranslationTaskStatus
  currentTime: number
  playbackRate: number
  hideZh: boolean
  hydrated: boolean
  startedAt: number
  translatedIds: Set<number>
  inFlightIds: Set<number>
  failedIds: Set<number>
  retryCountBySentence: Map<number, number>
  nextRetryAt: number
  error: string | null
  retryable: boolean
  updatedAt: number
  metrics: {
    firstSentenceMs: number | null
    firstFiveMs: number | null
    requestsSent: number
    cacheHits: number
    sentencesTranslated: number
    totalModelMs: number
  }
}

const PERSIST_KEY = 'dtl.translationTasks.v1'
const MAX_RETRIES_PER_SENTENCE = 3
const CIRCUIT_BREAKER_THRESHOLD = 4
const CIRCUIT_BREAKER_COOLDOWN_MS = 12_000
const SSE_IDLE_TIMEOUT_MS = 22_000
const REQUEST_TIMEOUT_MS = 50_000
// Let the currently visible cold line reach the provider ahead of prefetch.
// Do not wait for the model to finish before buffering the following cues.
const FIRST_LINE_HEAD_START_MS = 350
// Ling Studio's public API supports two request starts per second. Keep
// per-client bursts within that budget, even if an edge-cache hit is instant.
const TRANSLATION_START_WINDOW_MS = 1000
const MAX_STARTS_PER_WINDOW = 2
const FIRST_LINE_CHAR_BUDGET = 400

const PRIORITY_RANK: Record<TranslationPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
}

export interface BatchSelection {
  priority: TranslationPriority
  sentences: Sentence[]
  contextBefore: Array<{ i: number; en: string }>
  contextAfter: Array<{ i: number; en: string }>
}

/**
 * Pure helper: compute dynamic lookahead buffer duration (seconds) based on playback rate,
 * subtitle density, measured model throughput, and rate-limit state.
 */
export function computeBufferAheadSeconds(params: {
  playbackRate: number
  sentencesPerMinute: number
  avgMsPerSentence: number
  rateLimited: boolean
}): number {
  const rate = Math.max(0.5, Math.min(2.5, params.playbackRate || 1))
  let base = 75 * rate
  // High subtitle density or slower model -> expand buffer up to 120s
  if (params.sentencesPerMinute > 18) base += 15
  if (params.avgMsPerSentence > 700) base += 25
  if (params.rateLimited) base = Math.min(base, 65)
  return Math.max(60, Math.min(120, Math.round(base)))
}

/**
 * Pure helper: pick the highest-priority untranslated batch anchored at `currentTime`.
 * Never blindly translates from sentence 0 when the user is listening at minute 20.
 */
export function selectNextTranslationBatch(params: {
  sentences: Sentence[]
  translatedIds: ReadonlySet<number>
  inFlightIds: ReadonlySet<number>
  failedIds: ReadonlySet<number>
  currentTime: number
  playbackRate: number
  avgMsPerSentence: number
  rateLimited: boolean
  isFirstBatch: boolean
  urgentOnly?: boolean
}): BatchSelection | null {
  const { sentences, translatedIds, inFlightIds, failedIds, currentTime } = params
  if (!sentences.length) return null

  const isEligible = (s: Sentence) =>
    !translatedIds.has(s.i) && !inFlightIds.has(s.i) && !failedIds.has(s.i) && !isValidTranslationText(s.zh)

  // Same boundary as the player: an exact cue start belongs to that cue, not the prior one.
  const anchor = sentenceAt(sentences, currentTime)

  // Estimate subtitle density (sentences per minute) around anchor
  const windowStart = Math.max(0, anchor - 5)
  const windowEnd = Math.min(sentences.length - 1, anchor + 25)
  const spanSec = Math.max(10, (sentences[windowEnd]?.end ?? 0) - (sentences[windowStart]?.start ?? 0))
  const sentencesPerMinute = ((windowEnd - windowStart + 1) / spanSec) * 60
  const bufferAheadSec = computeBufferAheadSeconds({
    playbackRate: params.playbackRate,
    sentencesPerMinute,
    avgMsPerSentence: params.avgMsPerSentence,
    rateLimited: params.rateLimited,
  })

  const collectRange = (fromIdx: number, toIdx: number, limit: number): Sentence[] => {
    const picked: Sentence[] = []
    const clampedFrom = Math.max(0, fromIdx)
    const clampedTo = Math.min(sentences.length - 1, toIdx)
    for (let idx = clampedFrom; idx <= clampedTo && picked.length < limit; idx++) {
      const s = sentences[idx]
      if (isEligible(s)) picked.push(s)
    }
    return picked
  }

  const withContext = (priority: TranslationPriority, picked: Sentence[]): BatchSelection => {
    // Timed publisher paragraphs can be much longer than caption cues.
    // Bound output per request so the first paragraph does not queue behind
    // a full article or exhaust the provider's response token budget.
    const budget = priority === 'P0' ? (params.isFirstBatch ? FIRST_LINE_CHAR_BUDGET : 850) : 4000
    let chars = 0
    picked = picked.filter((s, idx) => {
      chars += s.en.length
      return idx === 0 || chars <= budget
    })
    const firstIdx = sentences.indexOf(picked[0])
    const lastIdx = sentences.indexOf(picked[picked.length - 1])
    const contextBefore = firstIdx > 0
      ? sentences.slice(Math.max(0, firstIdx - 2), firstIdx).map(({ i, en }) => ({ i, en }))
      : []
    const contextAfter = lastIdx >= 0 && lastIdx < sentences.length - 1
      ? sentences.slice(lastIdx + 1, lastIdx + 3).map(({ i, en }) => ({ i, en }))
      : []
    return { priority, sentences: picked, contextBefore, contextAfter }
  }

  // Preserve a short contextual opening batch. An unusually long timed
  // publisher paragraph gets its own request (plus short neighboring context).
  const activeSentence = sentences[anchor]
  if (activeSentence && isEligible(activeSentence)) {
    const size = params.isFirstBatch ? 4 : 3
    const picked = collectRange(anchor, anchor + 6, size)
    if (picked.length) return withContext('P0', picked)
  }

  // P1: next 1..10 sentences immediately following active sentence
  const p1Limit = params.isFirstBatch ? 5 : (params.avgMsPerSentence > 900 ? 4 : 6)
  // Fill the normal lane with nearby rows too. Previously a 4 + 6 + 1 opening
  // burst paid for three starts while translating only eleven sentences.
  const p1 = collectRange(anchor + 1, anchor + 10, p1Limit)
  if (!params.urgentOnly && !params.rateLimited && p1.length && p1.length < p1Limit) {
    p1.push(...collectRange(anchor + 11, anchor + 22, 12 - p1.length))
  }
  if (p1.length) return withContext('P1', p1)

  if (params.urgentOnly) return null

  // P2: buffer window 60-120s ahead of currentTime
  const horizonTime = currentTime + bufferAheadSec
  let p2End = anchor + 10
  while (p2End + 1 < sentences.length && sentences[p2End + 1].start <= horizonTime) {
    p2End++
  }
  const p2BatchSize = params.rateLimited ? 8 : (params.avgMsPerSentence > 800 ? 10 : 14)
  const p2 = collectRange(anchor + 1, p2End, p2BatchSize)
  if (p2.length) return withContext('P2', p2)

  // P3: nearby sentences right before current position or immediately after P2 horizon
  const p3Before = collectRange(Math.max(0, anchor - 5), anchor - 1, 6)
  if (p3Before.length) return withContext('P3', p3Before)
  const p3After = collectRange(p2End + 1, Math.min(sentences.length - 1, p2End + 16), 12)
  if (p3After.length) return withContext('P3', p3After)

  // P4: remaining untranslated sentences anywhere in the episode (forward from anchor first, then wrap around)
  const p4BatchSize = params.rateLimited ? 12 : 20
  const forwardTail = collectRange(p2End + 1, sentences.length - 1, p4BatchSize)
  if (forwardTail.length) return withContext('P4', forwardTail)
  const earlierTail = collectRange(0, Math.max(0, anchor - 1), p4BatchSize)
  if (earlierTail.length) return withContext('P4', earlierTail)

  return null
}

function readPersistedTasks(): Record<string, PersistedTaskState> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(PERSIST_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, PersistedTaskState>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writePersistedTasks(tasks: Map<string, EpisodeTask>) {
  if (typeof localStorage === 'undefined') return
  try {
    const out: Record<string, PersistedTaskState> = {}
    for (const [id, task] of tasks) {
      if (task.status === 'completed' || task.status === 'cancelled') continue
      out[id] = {
        episodeId: id,
        title: task.title,
        status: task.status,
        lastTime: task.currentTime,
        updatedAt: task.updatedAt,
      }
    }
    localStorage.setItem(PERSIST_KEY, JSON.stringify(out))
  } catch {
    // storage quota errors never break translation
  }
}

export class TranslationScheduler {
  private readonly tasks = new Map<string, EpisodeTask>()
  private readonly activeBatches = new Map<number, ActiveBatch>()
  private readonly listeners = new Set<(episodeId: string, snapshot: TranslationTaskSnapshot) => void>()
  private readonly snapshotCache = new Map<string, TranslationTaskSnapshot>()
  private activeEpisodeId: string | null = null
  private nextBatchId = 1
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimerAt = 0
  private readonly recentStarts: { at: number }[] = []
  private consecutiveProviderFailures = 0
  private circuitOpenUntil = 0
  private rateLimitedUntil = 0
  private readonly maxNormalConcurrency: number
  private readonly maxUrgentConcurrency: number
  private readonly fetchImpl: typeof fetch
  private readonly persistTasks: boolean
  private readonly envHooksAttached: boolean
  private online = typeof navigator === 'undefined' || navigator.onLine !== false
  private hidden = typeof document === 'undefined' ? false : Boolean(document.hidden)

  constructor(options: {
    maxNormalConcurrency?: number
    maxUrgentConcurrency?: number
    fetchImpl?: typeof fetch
    attachBrowserEvents?: boolean
    persistTasks?: boolean
  } = {}) {
    this.maxNormalConcurrency = options.maxNormalConcurrency ?? 2
    this.maxUrgentConcurrency = options.maxUrgentConcurrency ?? 1
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args))
    this.persistTasks = options.persistTasks ?? true
    this.envHooksAttached = Boolean(options.attachBrowserEvents && typeof window !== 'undefined')
    if (this.envHooksAttached) {
      window.addEventListener('online', this.handleOnline)
      window.addEventListener('offline', this.handleOffline)
      window.addEventListener(AI_PROFILE_CHANGE, this.handleProfileChange)
      window.addEventListener('storage', this.handleProfileChange)
      document.addEventListener('visibilitychange', this.handleVisibility)
      window.addEventListener('pageshow', this.handleVisibility)
    }
  }

  destroy() {
    if (this.envHooksAttached && typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline)
      window.removeEventListener('offline', this.handleOffline)
      window.removeEventListener(AI_PROFILE_CHANGE, this.handleProfileChange)
      window.removeEventListener('storage', this.handleProfileChange)
      document.removeEventListener('visibilitychange', this.handleVisibility)
      window.removeEventListener('pageshow', this.handleVisibility)
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    for (const batch of this.activeBatches.values()) batch.controller.abort()
    this.activeBatches.clear()
    this.tasks.clear()
    this.snapshotCache.clear()
  }

  private handleProfileChange = (event: Event) => {
    if (event.type === 'storage' && (event as StorageEvent).key !== AI_PROFILE_STORAGE) return
    this.rateLimitedUntil = 0
    this.circuitOpenUntil = 0
    this.consecutiveProviderFailures = 0
    // Abort stale requests without dropping completed lines; then use the new profile.
    for (const task of this.tasks.values()) {
      if (task.status === 'completed' || task.status === 'cancelled') continue
      this.abortBatchesForEpisode(task.episodeId, true)
      task.failedIds.clear()
      task.retryCountBySentence.clear()
      task.nextRetryAt = 0
      task.error = null
      task.retryable = true
      this.recomputeStatus(task)
      this.notify(task)
    }
    this.pump()
  }

  private handleOnline = () => {
    this.online = true
    this.circuitOpenUntil = 0
    this.consecutiveProviderFailures = 0
    for (const task of this.tasks.values()) {
      if (task.status === 'paused' || task.status === 'failed' || task.status === 'retrying') {
        if (!task.hideZh) {
          task.failedIds.clear()
          task.retryCountBySentence.clear()
          task.nextRetryAt = 0
          task.error = null
          this.recomputeStatus(task)
          this.notify(task)
        }
      }
    }
    this.pump()
  }

  private handleOffline = () => {
    this.online = false
    for (const batch of this.activeBatches.values()) {
      batch.controller.abort()
    }
    for (const task of this.tasks.values()) {
      if (task.status === 'running' || task.status === 'queued' || task.status === 'retrying') {
        task.status = 'paused'
        task.updatedAt = Date.now()
        this.notify(task)
      }
    }
  }

  private handleVisibility = () => {
    this.hidden = typeof document !== 'undefined' && document.hidden
    if (!this.hidden && this.online) {
      for (const task of this.tasks.values()) {
        if (task.status === 'paused' && !task.hideZh) {
          this.recomputeStatus(task)
          this.notify(task)
        }
      }
      this.pump()
    }
  }

  subscribe(listener: (episodeId: string, snapshot: TranslationTaskSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot(episodeId: string): TranslationTaskSnapshot | null {
    const task = this.tasks.get(episodeId)
    if (!task) return null
    let cached = this.snapshotCache.get(episodeId)
    if (!cached) {
      cached = this.buildSnapshot(task)
      this.snapshotCache.set(episodeId, cached)
    }
    return cached
  }

  getPersistedPendingEpisodeIds(): string[] {
    return Object.keys(readPersistedTasks())
  }

  /**
   * Idempotently ensure translation is scheduled for an episode.
   * Safe to call on mount, re-render, subtitle refresh, import, or seek.
   */
  ensureEpisode(input: TranslationEpisodeInput): TranslationTaskSnapshot {
    const { episodeId, sentences } = input
    const switched = this.activeEpisodeId !== episodeId
    this.activeEpisodeId = episodeId

    const revision = computeSourceRevision(sentences)
    let task = this.tasks.get(episodeId)
    // A progressive ASR chunk can append captions while the previous first line is
    // still translating. Same ID + source text prefix means those batches remain
    // valid. Profile changes separately abort outstanding work before rescheduling.
    const extendsPrefix = task && task.status !== 'cancelled' && sentences.length > task.sentences.length
      && task.sentences.every((line, index) => line.i === sentences[index].i && line.en === sentences[index].en)
    if (task && extendsPrefix) {
      task.sentences = sentences
      task.sourceRevision = revision
      task.sentenceById = new Map(sentences.map(line => [line.i, line]))
      task.indexById = new Map(sentences.map((line, index) => [line.i, index]))
      for (const [id] of getCachedTranslationsSync(episodeId, sentences)) task.translatedIds.add(id)
      task.updatedAt = Date.now()
      this.recomputeStatus(task)
      this.notify(task)
    }
    const needsNewStructure = !task || task.sourceRevision !== revision || task.status === 'cancelled'

    if (needsNewStructure) {
      // Abort stale batches if revision changed
      if (task) this.abortBatchesForEpisode(episodeId)
      const syncCached = getCachedTranslationsSync(episodeId, sentences)
      const translatedIds = new Set<number>(syncCached.keys())
      const sentenceById = new Map<number, Sentence>()
      const indexById = new Map<number, number>()
      sentences.forEach((s, idx) => {
        sentenceById.set(s.i, s)
        indexById.set(s.i, idx)
        if (isValidTranslationText(s.zh)) translatedIds.add(s.i)
      })
      const persisted = readPersistedTasks()[episodeId]
      task = {
        episodeId,
        title: input.title,
        sentences,
        sentenceById,
        indexById,
        sourceRevision: revision,
        cacheable: input.cacheable !== false,
        status: translatedIds.size >= sentences.length ? 'completed' : (input.hideZh ? 'paused' : 'queued'),
        currentTime: input.currentTime ?? persisted?.lastTime ?? 0,
        playbackRate: input.playbackRate ?? 1,
        hideZh: Boolean(input.hideZh),
        hydrated: false,
        startedAt: performance.now(),
        translatedIds,
        inFlightIds: new Set(),
        failedIds: new Set(),
        retryCountBySentence: new Map(),
        nextRetryAt: 0,
        error: null,
        retryable: true,
        updatedAt: Date.now(),
        metrics: {
          firstSentenceMs: null,
          firstFiveMs: null,
          requestsSent: 0,
          cacheHits: translatedIds.size,
          sentencesTranslated: 0,
          totalModelMs: 0,
        },
      }
      this.tasks.set(episodeId, task)
      this.notify(task)
      void this.hydrateAndStart(task)
      return this.getSnapshot(episodeId)!
    }

    // Update dynamic parameters on existing task idempotently
    const currentTask = task!
    let changed = false
    if (input.currentTime !== undefined && Math.abs(input.currentTime - currentTask.currentTime) >= 0.5) {
      const jumped = Math.abs(input.currentTime - currentTask.currentTime) >= 8
      currentTask.currentTime = input.currentTime
      if (jumped) this.onSeekJump(currentTask)
    }
    if (input.playbackRate !== undefined && input.playbackRate !== currentTask.playbackRate) {
      currentTask.playbackRate = input.playbackRate
    }
    if (input.hideZh !== undefined && input.hideZh !== currentTask.hideZh) {
      currentTask.hideZh = input.hideZh
      changed = true
      if (input.hideZh) {
        this.abortBatchesForEpisode(episodeId, false)
        if (currentTask.status !== 'completed') currentTask.status = 'paused'
      } else {
        this.recomputeStatus(currentTask)
      }
    }
    if (switched && currentTask.hydrated) this.onSeekJump(currentTask)
    if (changed) this.notify(currentTask)
    if (currentTask.hydrated && !currentTask.hideZh && currentTask.status !== 'completed') {
      this.pump()
    }
    return this.getSnapshot(episodeId)!
  }

  /** Update playback position; immediately reprioritizes P0/P1 on seeks. */
  updatePlaybackPosition(episodeId: string, currentTime: number, playbackRate?: number): void {
    const task = this.tasks.get(episodeId)
    if (!task || task.status === 'cancelled' || task.status === 'completed') return
    this.activeEpisodeId = episodeId
    const jumped = Math.abs(currentTime - task.currentTime) >= 6
    task.currentTime = currentTime
    if (playbackRate !== undefined && Number.isFinite(playbackRate)) {
      task.playbackRate = playbackRate
    }
    if (jumped) {
      this.onSeekJump(task)
    }
    if (!task.hideZh && task.hydrated) {
      this.pump()
    }
  }

  /** Pause or resume non-essential translation when user toggles Chinese display. */
  setHideZh(episodeId: string, hideZh: boolean): void {
    const task = this.tasks.get(episodeId)
    if (!task || task.hideZh === hideZh) return
    task.hideZh = hideZh
    if (hideZh) {
      this.abortBatchesForEpisode(episodeId, false)
      if (task.status !== 'completed' && task.status !== 'cancelled') {
        task.status = 'paused'
      }
      this.notify(task)
      return
    }
    this.recomputeStatus(task)
    this.notify(task)
    if (task.hydrated) this.pump()
  }

  /** Explicit user retry ONLY when auto-recovery has failed. */
  retryEpisode(episodeId: string): void {
    const task = this.tasks.get(episodeId)
    if (!task || task.status === 'cancelled') return
    this.circuitOpenUntil = 0
    this.consecutiveProviderFailures = 0
    task.failedIds.clear()
    task.retryCountBySentence.clear()
    task.nextRetryAt = 0
    task.error = null
    task.retryable = true
    this.recomputeStatus(task)
    this.notify(task)
    this.pump()
  }

  /** Cancel and isolate an episode completely (e.g. when user deletes an episode). */
  cancelEpisode(episodeId: string): void {
    const task = this.tasks.get(episodeId)
    this.abortBatchesForEpisode(episodeId, true)
    if (task) {
      task.status = 'cancelled'
      task.inFlightIds.clear()
      task.updatedAt = Date.now()
      this.notify(task)
      this.tasks.delete(episodeId)
      this.snapshotCache.delete(episodeId)
      if (this.persistTasks) writePersistedTasks(this.tasks)
    }
    if (this.activeEpisodeId === episodeId) this.activeEpisodeId = null
  }

  private onSeekJump(task: EpisodeTask) {
    const anchor = task.sentences[sentenceAt(task.sentences, task.currentTime)]
    // Ordinary playback often advances by 6+ seconds between cues. Do not
    // continuously throw away useful background batches on those transitions.
    if (!anchor || task.hideZh || task.translatedIds.has(anchor.i) || task.inFlightIds.has(anchor.i)) return
    const counts = this.activeCounts()
    if (counts.urgent < this.maxUrgentConcurrency || counts.normal < this.maxNormalConcurrency) return
    // Only preempt a single stale lane, and release ownership before aborting.
    const stale = [...this.activeBatches.values()].sort((a, b) =>
      PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority])[0]
    if (!stale) return
    this.activeBatches.delete(stale.id)
    const owner = this.tasks.get(stale.episodeId)
    for (const sid of stale.sentenceIds) owner?.inFlightIds.delete(sid)
    stale.controller.abort()
  }

  private abortBatchesForEpisode(episodeId: string, includeUrgent = true) {
    const task = this.tasks.get(episodeId)
    for (const [id, batch] of this.activeBatches) {
      if (batch.episodeId !== episodeId) continue
      if (!includeUrgent && batch.urgent) continue
      batch.controller.abort()
      this.activeBatches.delete(id)
      if (task) {
        for (const sid of batch.sentenceIds) task.inFlightIds.delete(sid)
      }
    }
  }

  private async hydrateAndStart(task: EpisodeTask): Promise<void> {
    if (isEpisodeTombstoned(task.episodeId) || task.status === 'cancelled') return
    const { translations, cacheHits } = await hydrateEpisodeTranslations(task.episodeId, task.sentences)
    const current = this.tasks.get(task.episodeId)
    if (current !== task || isEpisodeTombstoned(task.episodeId) || current.status === 'cancelled') {
      return
    }
    for (const id of translations.keys()) {
      task.translatedIds.add(id)
    }
    task.metrics.cacheHits = Math.max(task.metrics.cacheHits, cacheHits)
    task.hydrated = true
    this.recomputeStatus(task)
    this.notify(task)
    if (!task.hideZh && task.status !== 'completed') {
      if (task.episodeId === this.activeEpisodeId) this.onSeekJump(task)
      this.pump()
    }
  }

  private recomputeStatus(task: EpisodeTask) {
    if (task.status === 'cancelled') return
    const total = task.sentences.length
    const completed = task.translatedIds.size
    if (total === 0 || completed >= total) {
      task.status = 'completed'
      task.error = null
    } else if (task.hideZh || !this.online) {
      task.status = 'paused'
    } else if (task.inFlightIds.size > 0) {
      task.status = 'running'
    } else if (task.nextRetryAt > Date.now()) {
      task.status = 'retrying'
    } else {
      const remainingRunnable = task.sentences.some(s => !task.translatedIds.has(s.i) && !task.failedIds.has(s.i))
      if (!remainingRunnable && task.failedIds.size > 0) {
        task.status = 'failed'
      } else if (completed > 0) {
        task.status = 'partial'
      } else {
        task.status = 'queued'
      }
    }
    task.updatedAt = Date.now()
  }

  private buildSnapshot(task: EpisodeTask): TranslationTaskSnapshot {
    const avgMsPerSentence = task.metrics.sentencesTranslated > 0
      ? Math.round(task.metrics.totalModelMs / task.metrics.sentencesTranslated)
      : 0
    return {
      episodeId: task.episodeId,
      status: task.status,
      total: task.sentences.length,
      completed: task.translatedIds.size,
      pending: Math.max(0, task.sentences.length - task.translatedIds.size),
      inFlight: task.inFlightIds.size,
      error: task.error,
      retryable: task.retryable,
      updatedAt: task.updatedAt,
      metrics: {
        firstSentenceMs: task.metrics.firstSentenceMs,
        firstFiveMs: task.metrics.firstFiveMs,
        requestsSent: task.metrics.requestsSent,
        cacheHits: task.metrics.cacheHits,
        avgMsPerSentence,
      },
    }
  }

  private notify(task: EpisodeTask) {
    const snap = this.buildSnapshot(task)
    this.snapshotCache.set(task.episodeId, snap)
    if (this.persistTasks) writePersistedTasks(this.tasks)
    for (const listener of this.listeners) {
      try {
        listener(task.episodeId, snap)
      } catch {
        // ignore listener errors
      }
    }
  }

  private schedulePumpAt(targetMs: number) {
    if (this.retryTimer !== null && this.retryTimerAt <= targetMs) return
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimerAt = targetMs
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.retryTimerAt = 0
      this.pump()
    }, Math.max(10, targetMs - Date.now()))
  }

  private activeCounts(): { normal: number; urgent: number } {
    let normal = 0
    let urgent = 0
    for (const batch of this.activeBatches.values()) {
      if (batch.urgent) urgent++
      else normal++
    }
    return { normal, urgent }
  }

  private pump(): void {
    if (!this.online || this.hidden) return
    const now = Date.now()
    if (this.circuitOpenUntil > now) {
      this.schedulePumpAt(this.circuitOpenUntil)
      return
    }
    if (this.rateLimitedUntil > now) {
      this.schedulePumpAt(this.rateLimitedUntil)
      return
    }

    const activeTask = this.activeEpisodeId ? this.tasks.get(this.activeEpisodeId) : undefined
    const currentId = activeTask?.sentences[sentenceAt(activeTask.sentences, activeTask.currentTime)]?.i
    const opening = [...this.activeBatches.values()].find(batch =>
      batch.episodeId === this.activeEpisodeId && batch.headStartUntil > now &&
        currentId !== undefined && batch.sentenceIds.includes(currentId),
    )
    if (opening) {
      this.schedulePumpAt(opening.headStartUntil)
      return
    }

    const rateLimited = this.rateLimitedUntil > 0 && now - this.rateLimitedUntil < 30_000
    const allowedNormal = rateLimited ? 1 : this.maxNormalConcurrency

    // Prioritize active episode first, then any other non-paused queued episodes
    const orderedTasks = [...this.tasks.values()]
      .filter(task => task.hydrated && !task.hideZh && task.status !== 'completed' && task.status !== 'cancelled' && task.status !== 'failed')
      .sort((a, b) => {
        if (a.episodeId === this.activeEpisodeId && b.episodeId !== this.activeEpisodeId) return -1
        if (b.episodeId === this.activeEpisodeId && a.episodeId !== this.activeEpisodeId) return 1
        return b.updatedAt - a.updatedAt
      })

    let earliestRetry = Infinity
    for (const task of orderedTasks) {
      if (task.nextRetryAt > now) {
        earliestRetry = Math.min(earliestRetry, task.nextRetryAt)
        continue
      }

      while (true) {
        const counts = this.activeCounts()
        const hasNormalSlot = counts.normal < allowedNormal
        const hasUrgentSlot = counts.urgent < this.maxUrgentConcurrency
        if (!hasNormalSlot && !hasUrgentSlot) break

        const isActive = task.episodeId === this.activeEpisodeId
        // Background episodes never occupy the reserved urgent lane or run while active episode still has P0/P1/P2 work
        if (!isActive && !hasNormalSlot) break

        const urgentOnly = !hasNormalSlot
        const avgMsPerSentence = task.metrics.sentencesTranslated > 0
          ? task.metrics.totalModelMs / task.metrics.sentencesTranslated
          : 400
        const selection = selectNextTranslationBatch({
          sentences: task.sentences,
          translatedIds: task.translatedIds,
          inFlightIds: task.inFlightIds,
          failedIds: task.failedIds,
          currentTime: task.currentTime,
          playbackRate: task.playbackRate,
          avgMsPerSentence,
          rateLimited,
          isFirstBatch: task.metrics.requestsSent === 0,
          urgentOnly,
        })
        if (!selection) break

        const isUrgent = selection.priority === 'P0' || selection.priority === 'P1'
        // Use urgent slot for P0/P1 when normal slots are busy (or always reserve urgent slot for urgent work)
        const useUrgentLane = isUrgent && (hasUrgentSlot && (!hasNormalSlot || counts.urgent === 0))
        if (!useUrgentLane && !hasNormalSlot) break

        const startMs = Date.now()
        this.recentStarts.sort((a, b) => a.at - b.at)
        while (this.recentStarts.length && this.recentStarts[0].at <= startMs - TRANSLATION_START_WINDOW_MS) this.recentStarts.shift()
        if (this.recentStarts.length >= MAX_STARTS_PER_WINDOW) {
          this.schedulePumpAt(this.recentStarts[0].at + TRANSLATION_START_WINDOW_MS)
          return
        }
        const stamp = { at: startMs }
        this.recentStarts.push(stamp)
        const firstLine = isActive && selection.priority === 'P0' && task.metrics.requestsSent === 0
        const batch = this.dispatchBatch(task, selection, useUrgentLane, firstLine ? startMs + FIRST_LINE_HEAD_START_MS : 0)
        // Dispatch synchronously notifies listeners and serializes the body
        // before calling fetch. Count the budget from the transport start,
        // not from reservation time, so slow devices get the full head start.
        stamp.at = Date.now()
        if (firstLine) {
          batch.headStartUntil = stamp.at + FIRST_LINE_HEAD_START_MS
          this.schedulePumpAt(batch.headStartUntil)
          return
        }
      }
    }

    if (Number.isFinite(earliestRetry)) {
      this.schedulePumpAt(earliestRetry)
    }
  }

  private dispatchBatch(task: EpisodeTask, selection: BatchSelection, urgent: boolean, headStartUntil: number): ActiveBatch {
    const batchId = this.nextBatchId++
    const controller = new AbortController()
    const sentenceIds = selection.sentences.map(s => s.i)
    for (const sid of sentenceIds) task.inFlightIds.add(sid)
    task.metrics.requestsSent++
    task.status = 'running'
    task.updatedAt = Date.now()
    const startedAt = performance.now()

    const batch: ActiveBatch = {
      id: batchId,
      episodeId: task.episodeId,
      priority: selection.priority,
      sentenceIds,
      controller,
      urgent,
      startedAt,
      headStartUntil,
    }
    this.activeBatches.set(batchId, batch)
    this.notify(task)

    void this.runBatch(task, batch, selection)
    return batch
  }

  private async runBatch(task: EpisodeTask, batch: ActiveBatch, selection: BatchSelection): Promise<void> {
    const receivedIds = new Set<number>()
    let streamError: { message: string; retryable: boolean; retryAfterMs?: number } | null = null
    let timedOut = false
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    try {
      const requestTimeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true
          batch.controller.abort()
          reject(Object.assign(new Error('翻译请求超时'), { retryable: true }))
        }, REQUEST_TIMEOUT_MS)
      })

      const response = await Promise.race([
        this.fetchImpl('/api/ai/translate-podcast', {
          method: 'POST',
          headers: aiRequestHeaders(undefined, { Accept: 'text/event-stream' }),
          signal: batch.controller.signal,
          body: JSON.stringify({
            title: task.title,
            stream: true,
            includeKeywords: false,
            cacheable: task.cacheable,
            contextBefore: selection.contextBefore,
            contextAfter: selection.contextAfter,
            sentences: selection.sentences.map(({ i, start, end, en }) => ({ i, start, end, en })),
          }),
        }),
        requestTimeout,
      ])

      if (!response.ok) {
        const retryAfter = Number(response.headers.get('retry-after') || '')
        const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined
        const body = await response.json().catch(() => ({})) as { error?: string }
        const retryable = response.status === 429 || response.status >= 500 || response.status === 408
        if (response.status === 429) {
          this.rateLimitedUntil = Date.now() + (retryAfterMs ?? 5_000)
        }
        streamError = {
          message: body.error || '中文翻译暂时不可用，英文字幕仍可正常使用。',
          retryable,
          retryAfterMs,
        }
      } else {
        const contentType = (response.headers.get('content-type') || '').toLowerCase()
        if (contentType.includes('text/event-stream') && response.body) {
          streamError = await this.consumeSseResponse(task, batch, response.body, receivedIds)
        } else {
          // Graceful fallback if an intermediary or test mock returns standard JSON
          const json = await response.json() as {
            sentences?: Array<{ i: number; zh: string }>
            translationProvider?: string
          }
          const writes = []
          for (const row of json.sentences ?? []) {
            const target = task.sentenceById.get(row.i)
            if (!target || !batch.sentenceIds.includes(row.i) || !isValidTranslationText(row.zh)) continue
            receivedIds.add(row.i)
            writes.push({
              sentenceId: row.i,
              en: target.en,
              translation: row.zh.trim(),
              provider: json.translationProvider || 'default',
              model: json.translationProvider || 'default',
              promptVersion: 'json-compat',
              sourceRevision: task.sourceRevision,
            })
          }
          if (writes.length) {
            await this.commitReceivedSentences(task, batch, writes)
          }
        }
      }
    } catch (err) {
      if (!batch.controller.signal.aborted) {
        streamError = {
          message: err instanceof Error ? err.message : '网络连接不稳定，中文翻译暂时不可用。',
          retryable: true,
        }
      }
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle)
      if (this.activeBatches.delete(batch.id)) {
        for (const sid of batch.sentenceIds) task.inFlightIds.delete(sid)
      }
    }

    if ((batch.controller.signal.aborted && !timedOut) || this.tasks.get(task.episodeId) !== task || task.status === 'cancelled') {
      if (this.tasks.get(task.episodeId) === task && task.status !== 'cancelled') {
        this.recomputeStatus(task)
        this.notify(task)
      }
      this.pump()
      return
    }

    const elapsedMs = Math.max(1, performance.now() - batch.startedAt)
    if (receivedIds.size > 0) {
      this.consecutiveProviderFailures = 0
      task.metrics.sentencesTranslated += receivedIds.size
      task.metrics.totalModelMs += elapsedMs
      task.error = null
    }

    const missingIds = batch.sentenceIds.filter(id => !task.translatedIds.has(id))
    if (missingIds.length) {
      const retryable = streamError ? streamError.retryable : true
      if (!receivedIds.size) {
        this.consecutiveProviderFailures++
        if (this.consecutiveProviderFailures >= CIRCUIT_BREAKER_THRESHOLD) {
          this.circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS
        }
      }
      let anyRetryScheduled = false
      let maxAttemptsSeen = 0
      for (const sid of missingIds) {
        const nextCount = (task.retryCountBySentence.get(sid) ?? 0) + 1
        task.retryCountBySentence.set(sid, nextCount)
        maxAttemptsSeen = Math.max(maxAttemptsSeen, nextCount)
        if (!retryable || nextCount > MAX_RETRIES_PER_SENTENCE) {
          task.failedIds.add(sid)
        } else {
          anyRetryScheduled = true
        }
      }

      if (anyRetryScheduled) {
        const baseBackoff = Math.min(15_000, 1000 * (2 ** Math.min(3, maxAttemptsSeen - 1)))
        const jitter = Math.round(Math.random() * 400)
        const waitMs = Math.max(streamError?.retryAfterMs ?? 0, baseBackoff + jitter)
        task.nextRetryAt = Math.max(task.nextRetryAt, Date.now() + waitMs)
      } else {
        task.error = streamError?.message || '中文翻译暂时不可用，英文字幕仍可正常使用。'
        task.retryable = true
      }
    }

    this.recomputeStatus(task)
    this.notify(task)
    this.pump()
  }

  private async consumeSseResponse(
    task: EpisodeTask,
    batch: ActiveBatch,
    body: ReadableStream<Uint8Array>,
    receivedIds: Set<number>,
  ): Promise<{ message: string; retryable: boolean; retryAfterMs?: number } | null> {
    const reader = body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let streamError: { message: string; retryable: boolean; retryAfterMs?: number } | null = null

    const readChunk = async () => {
      let idleTimer: ReturnType<typeof setTimeout> | null = null
      try {
        return await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            idleTimer = setTimeout(() => {
              void reader.cancel().catch(() => {})
              reject(new Error('流式翻译等待超时'))
            }, SSE_IDLE_TIMEOUT_MS)
          }),
        ])
      } finally {
        if (idleTimer !== null) clearTimeout(idleTimer)
      }
    }

    const handleFrame = async (frame: string) => {
      let eventName = 'message'
      const dataLines: string[] = []
      for (const rawLine of frame.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim()
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trim())
      }
      if (!dataLines.length) return
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
      } catch {
        return
      }
      if (eventName === 'sentence') {
        const sentenceId = Number(payload.sentenceId ?? payload.i)
        const translation = String(payload.translation ?? payload.zh ?? '')
        const target = task.sentenceById.get(sentenceId)
        if (!target || !batch.sentenceIds.includes(sentenceId) || !isValidTranslationText(translation) || receivedIds.has(sentenceId)) return
        receivedIds.add(sentenceId)
        await this.commitReceivedSentences(task, batch, [{
          sentenceId,
          en: target.en,
          translation: translation.trim(),
          provider: String(payload.provider ?? 'ling'),
          model: String(payload.model ?? 'Ling-3.1-flash'),
          promptVersion: String(payload.promptVersion ?? 'zh-jsonl-v3'),
          sourceRevision: task.sourceRevision,
        }])
      } else if (eventName === 'error') {
        const retryAfterMs = typeof payload.retryAfterMs === 'number' ? payload.retryAfterMs : undefined
        if (payload.code === 'rate_limit') {
          this.rateLimitedUntil = Date.now() + (retryAfterMs ?? 5_000)
        }
        streamError = {
          message: String(payload.message || '中文翻译暂时不可用，英文字幕仍可正常使用。'),
          retryable: payload.retryable !== false,
          retryAfterMs,
        }
      }
    }

    try {
      while (!batch.controller.signal.aborted) {
        const { done, value } = await readChunk()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          if (frame.trim()) await handleFrame(frame)
        }
      }
      const tail = decoder.decode()
      if (tail) buffer += tail
      if (buffer.trim()) await handleFrame(buffer)
    } finally {
      reader.releaseLock()
    }
    return streamError
  }

  private async commitReceivedSentences(
    task: EpisodeTask,
    batch: ActiveBatch,
    writes: Array<{
      sentenceId: number
      en: string
      translation: string
      provider: string
      model: string
      promptVersion: string
      sourceRevision: string
    }>,
  ): Promise<void> {
    if (batch.controller.signal.aborted || this.tasks.get(task.episodeId) !== task ||
      isEpisodeTombstoned(task.episodeId) || task.status === 'cancelled') return
    const saved = await saveSentenceTranslations(task.episodeId, writes)
    if (!saved.size) return
    const elapsedSinceStart = Math.round(performance.now() - task.startedAt)
    for (const sid of saved.keys()) {
      task.translatedIds.add(sid)
      task.failedIds.delete(sid)
      task.retryCountBySentence.delete(sid)
    }
    if (task.metrics.firstSentenceMs === null) {
      task.metrics.firstSentenceMs = elapsedSinceStart
    }
    if (task.metrics.firstFiveMs === null && task.translatedIds.size >= Math.min(5, task.sentences.length)) {
      task.metrics.firstFiveMs = elapsedSinceStart
    }
    // Keep status fresh as each sentence arrives (avoid unnecessary persist churn on every single line)
    task.updatedAt = Date.now()
    if (task.translatedIds.size >= task.sentences.length) {
      task.status = 'completed'
      task.error = null
    }
    const snap = this.buildSnapshot(task)
    this.snapshotCache.set(task.episodeId, snap)
    for (const listener of this.listeners) {
      try { listener(task.episodeId, snap) } catch { /* ignore */ }
    }
  }
}

export const translationScheduler = new TranslationScheduler({
  attachBrowserEvents: true,
  persistTasks: true,
})
