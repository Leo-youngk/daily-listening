/**
 * EpisodeEngine — one Durable Object per episode (YouTube video or podcast
 * enclosure). Owns the episode's whole pipeline independently of any player:
 *
 *   captions: native → Apify (primary, fallback) → publisher/RSS → ASR for gaps
 *   translation: priority batches (P0..P4) on parallel lanes, global gate
 *
 * Its SQLite storage is the source of truth for the episode (jobs, cue
 * revisions, translations); D1 holds the cross-episode index used by cron
 * recovery, and R2 keeps the raw sources and final bilingual artifacts.
 * Every step is idempotent and resumable from storage after eviction/deploys.
 */
import { DurableObject } from 'cloudflare:workers'
import type {
  CaptionStatus, CreateEpisodeRequest, EngineCue, EngineCoverage, EngineProgress, EngineState, TranslationStatus,
} from '../../shared/engine-protocol.ts'
import { fnvHash } from '../../shared/engine-protocol.ts'
import { fetchPublicHttpUrl, parseRssOrAtomXml } from '../../functions/_lib/cf-ai.ts'
import type { Env } from './env.ts'
import { num } from './env.ts'
import {
  afterDailyReset, apifyActors, budgets, fallbackProvider, gateConfig, month, PRICE, primaryProvider, today,
} from './config.ts'
import type { GateOutcome } from './gate.ts'
import {
  assessTrack, combineCoverage, cueId, mergeCueLists, revisionOf, segmentSentences, untimedCues,
} from './lib/captions.ts'
import type { SourceTrack } from './lib/captions.ts'
import { fetchNativeYoutube } from './lib/sources/youtube-native.ts'
import {
  abortRun, ACTORS, findRunByNonce, getRun, isTerminal, readDataset, startRun, summarizeItems,
} from './lib/sources/apify.ts'
import type { ApifyConfig } from './lib/sources/apify.ts'
import { discoverFromDescription, fetchPublisher } from './lib/sources/publisher.ts'
import {
  BatchParser, buildTranslationPrompt, checkTranslation, duplicateFlags, glossaryCandidates,
  glossaryPrompt, localTranslation, maxTokensFor, parseGlossary, PROMPT_VERSION, repeatedSound, selectBatch,
} from './lib/translate.ts'
import type { BatchPlan, GlossaryEntry, Priority } from './lib/translate.ts'
import { chatStream, ProviderError } from './lib/providers.ts'
import type { ProviderSpec } from './lib/providers.ts'
import { AsrError, planWindows, probeAudio, recognizeWindow } from './lib/asr.ts'
import type { AudioMap } from './lib/asr.ts'
import { StorageGuard, StorageGuardError } from './lib/guard.ts'

interface EpisodeMeta {
  id: string
  kind: 'youtube' | 'podcast'
  videoId?: string
  audioUrl?: string
  feedUrl?: string
  transcriptUrl?: string
  title: string
  author: string
  durationSec: number
  description?: string
  createdAt: number
}

type JobStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled'

type JobRow = {
  id: string
  type: string
  status: JobStatus
  attempts: number
  next_at: number
  lease_until: number
  provider_run: string | null
  payload: string | null
  error: string | null
  created_at: number
  updated_at: number
  completed_at: number | null
}

type RevisionRow = {
  rev: string
  created_at: number
  source: string
  coverage: string
  cues: string
  timed: number
}

interface WorkItem {
  kind: 'translate' | 'asr' | 'repair'
  plan?: BatchPlan
  window?: { start: number; end: number }
  key: string
}

export const CODE_VERSION = '2026-12-17.3'
/**
 * Storage calls per minute per episode that no real workload reaches (a full batch commit is
 * at most ~2 calls per line, and an episode commits at most a couple of batches per second).
 */
const STORAGE_CALLS_PER_MINUTE = 30_000
const LANE_WALL_MS = 9 * 60_000
/** Real rounds wait seconds on a provider; ~500 fit in one lane. More than this means a spin. */
const LANE_MAX_ROUNDS = 2_000
const LANE_HEARTBEAT_MS = 60_000
const ALARM_WAKES_PER_MINUTE = 30
const BACKOFF = [2_000, 8_000, 30_000, 120_000, 600_000, 1_800_000]
/** Translation lines retry quickly; the batch shrinks instead of the wait growing. */
const LINE_BACKOFF = [1_000, 3_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000]
/** After this many failed attempts (both models), a line keeps its English text, flagged 'original'. */
const LINE_MAX_ATTEMPTS = 10
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export class EpisodeEngine extends DurableObject<Env> {
  private readonly sql: SqlStorage
  private cueCache: { rev: string; cues: EngineCue[]; index: Map<string, number> } | null = null
  private translated: Set<string> | null = null
  private readonly inflight = new Set<string>()
  private readonly asrInflight = new Set<number>()
  private glossaryCache: GlossaryEntry[] | null = null
  private failCache: Map<string, number> | null = null
  private readonly failAttempts = new Map<string, number>()
  private readonly busyJobs = new Set<string>()
  private readonly runningLanes = new Set<string>()
  private repairCache: Set<string> | null = null
  private advancing: Promise<void> | null = null
  private consecutivePrimaryFailures = 0

  /** Circuit breaker for the account-wide storage quota (see lib/guard.ts). */
  private readonly guard = new StorageGuard({ limitPerMinute: STORAGE_CALLS_PER_MINUTE, holdMs: 10 * 60_000, maxHoldMs: 24 * 3600_000 })

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const raw = ctx.storage.sql
    const guard = this.guard
    // Every storage call of this class goes through exec; the guard sees all of them.
    const exec = ((query: string, ...bindings: unknown[]) => {
      if (guard.check()) {
        console.error('storage guard tripped', ctx.id.toString(), guard.trips, new Date(guard.trippedUntil).toISOString())
        throw new StorageGuardError()
      }
      return raw.exec(query, ...bindings)
    }) as SqlStorage['exec']
    this.sql = { exec, get databaseSize() { return raw.databaseSize } } as unknown as SqlStorage
    ctx.blockConcurrencyWhile(async () => this.migrate())
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revs (rev TEXT PRIMARY KEY, created_at INTEGER NOT NULL, source TEXT NOT NULL,
        coverage TEXT NOT NULL, cues TEXT NOT NULL, timed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rev_ids (rev TEXT PRIMARY KEY, created_at INTEGER NOT NULL, ids TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tr (cue_id TEXT PRIMARY KEY, zh TEXT NOT NULL, en_hash TEXT NOT NULL, model TEXT,
        prompt TEXT, flag TEXT NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tr_seq ON tr(seq);
      CREATE TABLE IF NOT EXISTS trc (seq INTEGER PRIMARY KEY, items TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fails (cue_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS repairs (cue_id TEXT PRIMARY KEY, flag TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS inflight (key TEXT PRIMARY KEY, cue_ids TEXT NOT NULL, lane TEXT NOT NULL, lease_until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lanes (lane TEXT PRIMARY KEY, heartbeat INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, provider_run TEXT, payload TEXT, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER);
      CREATE TABLE IF NOT EXISTS glossary (en TEXT PRIMARY KEY, zh TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS asr (start REAL PRIMARY KEY, end REAL NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0, error TEXT, audio_sec REAL);
      CREATE TABLE IF NOT EXISTS sources (provider TEXT PRIMARY KEY, created_at INTEGER NOT NULL, coverage TEXT NOT NULL, track TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS costs (k TEXT PRIMARY KEY, v REAL NOT NULL);
    `)
  }

  /* ----------------------------------------------------------------- storage */

  /** Free-plan storage is metered per row: meta lives in memory and is written through only on change. */
  private metaCache: Map<string, string> | null = null

  private metaMap(): Map<string, string> {
    if (!this.metaCache) {
      this.metaCache = new Map(this.sql.exec<{ k: string; v: string }>('SELECT k, v FROM meta').toArray().map(r => [r.k, r.v]))
    }
    return this.metaCache
  }

  private meta<T>(key: string, fallback: T): T {
    const raw = this.metaMap().get(key)
    if (raw === undefined) return fallback
    try { return JSON.parse(raw) as T } catch { return fallback }
  }

  private setMeta(key: string, value: unknown) {
    const raw = JSON.stringify(value === undefined ? null : value)
    const map = this.metaMap()
    if (map.get(key) === raw) return
    map.set(key, raw)
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', key, raw)
  }

  /*
   * Buffered counters (metrics/costs) are flushed at most once a minute, and when a lane ends.
   * Budgets read the buffer too, so only the stored copy lags; an eviction loses at most a minute of counters.
   */
  private metricBuffer: Record<string, number> | null = null
  private costBuffer = new Map<string, number>()
  private tokenBuffer = 0
  private lastFlush = 0

  private metrics(): Record<string, number> {
    if (!this.metricBuffer) this.metricBuffer = this.meta<Record<string, number>>('metrics', {})
    return this.metricBuffer
  }

  private flushCounters(force = false) {
    const now = Date.now()
    if (!force && now - this.lastFlush < 60_000) return
    this.lastFlush = now
    if (this.metricBuffer) this.setMeta('metrics', this.metricBuffer)
    for (const [k, v] of this.costBuffer) {
      if (v) this.sql.exec('INSERT INTO costs (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v', k, v)
    }
    this.costBuffer.clear()
    if (this.tokenBuffer) {
      const tokens = this.tokenBuffer
      this.tokenBuffer = 0
      this.ctx.waitUntil(this.gateStub().reserve(`tokens:${today()}`, tokens, 0).then(() => {}).catch(() => {}))
    }
  }

  private episode(): EpisodeMeta | null {
    return this.meta<EpisodeMeta | null>('episode', null)
  }

  /**
   * One stored row per change: the version is stored, the time of the change is kept in memory
   * and stored with the next index sync (a few seconds later).
   */
  private updatedAtMem: number | null = null

  private bump() {
    this.setMeta('version', this.meta<number>('version', 0) + 1)
    this.updatedAtMem = Date.now()
  }

  private updatedAt(): number {
    return this.updatedAtMem ?? this.meta<number>('updatedAt', 0)
  }

  /** Latest committed translation chunk; derived from storage once, then kept in memory. */
  private seqMem: number | null = null

  private currentSeq(): number {
    if (this.seqMem === null) {
      const row = this.sql.exec<{ s: number | null }>('SELECT MAX(seq) AS s FROM trc').toArray()[0]
      // Episodes from the first (per-line) storage format only have the stored counter.
      this.seqMem = Math.max(this.meta<number>('seq', 0), row?.s ?? 0)
    }
    return this.seqMem
  }

  private addCost(key: string, delta: number) {
    if (!delta) return
    this.costBuffer.set(key, (this.costBuffer.get(key) ?? 0) + delta)
  }

  private costs(): Record<string, number> {
    const out = Object.fromEntries(this.sql.exec<{ k: string; v: number }>('SELECT k, v FROM costs').toArray().map(r => [r.k, r.v]))
    for (const [k, v] of this.costBuffer) out[k] = (out[k] ?? 0) + v
    return out
  }

  private job(id: string): JobRow | null {
    return this.sql.exec<JobRow>('SELECT * FROM jobs WHERE id = ?', id).toArray()[0] ?? null
  }

  private putJob(id: string, type: string, patch: Partial<JobRow>) {
    const now = Date.now()
    const existing = this.job(id)
    const row: JobRow = {
      id, type, status: 'queued', attempts: 0, next_at: 0, lease_until: 0, provider_run: null, payload: null, error: null,
      created_at: now, updated_at: now, completed_at: null, ...existing, ...patch,
    }
    row.updated_at = now
    this.sql.exec(`INSERT INTO jobs (id, type, status, attempts, next_at, lease_until, provider_run, payload, error, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempts = excluded.attempts, next_at = excluded.next_at,
        lease_until = excluded.lease_until, provider_run = excluded.provider_run, payload = excluded.payload, error = excluded.error,
        updated_at = excluded.updated_at, completed_at = excluded.completed_at`,
    row.id, row.type, row.status, row.attempts, row.next_at, row.lease_until, row.provider_run, row.payload, row.error,
    row.created_at, row.updated_at, row.completed_at)
  }

  private jobs(type?: string): JobRow[] {
    return type
      ? this.sql.exec<JobRow>('SELECT * FROM jobs WHERE type = ? ORDER BY created_at', type).toArray()
      : this.sql.exec<JobRow>('SELECT * FROM jobs ORDER BY created_at').toArray()
  }

  private currentRevision(): RevisionRow | null {
    const rev = this.meta<string | null>('rev', null)
    if (!rev) return null
    return this.sql.exec<RevisionRow>('SELECT * FROM revs WHERE rev = ?', rev).toArray()[0] ?? null
  }

  private cues(): EngineCue[] {
    const rev = this.meta<string | null>('rev', null)
    if (!rev) return []
    if (this.cueCache?.rev === rev) return this.cueCache.cues
    const row = this.currentRevision()
    const cues = row ? JSON.parse(row.cues) as EngineCue[] : []
    this.cueCache = { rev, cues, index: new Map(cues.map((c, k) => [c.id, k])) }
    return cues
  }

  /**
   * Translations are stored as one row per committed batch (trc), not one row per line:
   * Free-plan storage is metered per row written. Memory keeps the latest line state.
   */
  private trMap: Map<string, { zh: string; flag: string; seq: number }> | null = null

  private translations(): Map<string, { zh: string; flag: string; seq: number }> {
    if (!this.trMap) {
      const map = new Map<string, { zh: string; flag: string; seq: number }>()
      // Rows written by the first per-line format are still read.
      for (const r of this.sql.exec<{ cue_id: string; zh: string; flag: string; seq: number }>('SELECT cue_id, zh, flag, seq FROM tr').toArray()) {
        map.set(r.cue_id, { zh: r.zh, flag: r.flag, seq: r.seq })
      }
      for (const chunk of this.sql.exec<{ seq: number; items: string }>('SELECT seq, items FROM trc ORDER BY seq').toArray()) {
        for (const item of JSON.parse(chunk.items) as Array<{ id: string; zh: string; f: string }>) {
          map.set(item.id, { zh: item.zh, flag: item.f, seq: chunk.seq })
        }
      }
      this.trMap = map
    }
    return this.trMap
  }

  private translatedIds(): Set<string> {
    if (!this.translated) this.translated = new Set(this.translations().keys())
    return this.translated
  }

  private glossary(): GlossaryEntry[] {
    if (!this.glossaryCache) this.glossaryCache = this.sql.exec<GlossaryEntry>('SELECT en, zh FROM glossary').toArray()
    return this.glossaryCache
  }

  private coverageCache: { rev: string; coverage: EngineCoverage | null; timed: boolean; source: string } | null = null

  private revisionInfo(): { rev: string; coverage: EngineCoverage | null; timed: boolean; source: string } | null {
    const rev = this.meta<string | null>('rev', null)
    if (!rev) return null
    if (this.coverageCache?.rev !== rev) {
      const row = this.sql.exec<{ coverage: string; timed: number; source: string }>('SELECT coverage, timed, source FROM revs WHERE rev = ?', rev).toArray()[0]
      this.coverageCache = { rev, coverage: row ? JSON.parse(row.coverage) as EngineCoverage : null, timed: row ? row.timed === 1 : true, source: row?.source ?? '' }
    }
    return this.coverageCache
  }

  private coverage(): EngineCoverage | null {
    return this.revisionInfo()?.coverage ?? null
  }

  /* -------------------------------------------------------------- HTTP / RPC */

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (this.guard.tripped) {
      // Clients treat 503 as "engine unavailable" and fall back to the in-app flow.
      return Response.json({ error: 'storage_guard', until: this.guard.trippedUntil, trips: this.guard.trips }, { status: 503 })
    }
    try {
      switch (`${request.method} ${url.pathname}`) {
        case 'POST /create': return await this.handleCreate(await request.json() as CreateEpisodeRequest & { id: string; device?: string })
        case 'GET /state': return this.respondState(Number(url.searchParams.get('since') ?? 0) || 0, url.searchParams.get('rev'))
        case 'POST /playhead': return await this.handlePlayhead(await request.json() as { t: number; since?: number; rev?: string })
        case 'POST /interest': return this.handleInterest(await request.json() as { device: string; active: boolean })
        case 'POST /apify': return await this.handleApifyEvent(await request.json() as { nonce?: string; runId?: string })
        case 'POST /kick': await this.kick(); return Response.json({ ok: true })
        case 'GET /debug': return Response.json({ ...this.debug(), alarm: await this.ctx.storage.getAlarm(), advancing: Boolean(this.advancing), code: CODE_VERSION, now: Date.now() })
        case 'POST /retry': {
          // Operator action: retry every failed line now (normal operation never needs it).
          this.sql.exec('DELETE FROM fails')
          this.failCache = null
          this.failAttempts.clear()
          await this.scheduleSoon(0)
          return Response.json({ ok: true })
        }
        case 'POST /fault': return await this.injectFault(await request.json() as { kind: string; on?: boolean; minutes?: number })
        case 'GET /selftest': return Response.json(await this.selftest(url.searchParams.get('v')))
        default: return Response.json({ error: 'not_found' }, { status: 404 })
      }
    } catch (error) {
      console.warn('episode handler failed', (error as Error)?.message)
      return Response.json({ error: 'engine_error' }, { status: 500 })
    }
  }

  private async handleCreate(input: CreateEpisodeRequest & { id: string; device?: string }): Promise<Response> {
    let episode = this.episode()
    const now = Date.now()
    if (!episode) {
      const limits = budgets(this.env)
      const day = await this.gateStub().reserve(`episodes:${today()}`, 1, limits.episodesPerDay)
      if (!day.ok) return Response.json({ error: 'daily_limit', code: 'daily_limit' }, { status: 429 })
      episode = {
        id: input.id,
        kind: input.kind,
        videoId: input.videoId,
        audioUrl: input.audioUrl,
        feedUrl: input.feedUrl,
        transcriptUrl: input.transcriptUrl,
        title: (input.title ?? '').slice(0, 300),
        author: (input.author ?? '').slice(0, 200),
        durationSec: input.durationSec && input.durationSec > 0 ? input.durationSec : 0,
        createdAt: now,
      }
      this.setMeta('episode', episode)
      this.setMeta('captionStatus', 'discovering')
      this.setMeta('seq', 0)
      if (typeof input.position === 'number' && input.position > 0) this.setMeta('playhead', input.position)
    } else {
      // Fill metadata the first request did not know; never change identity.
      let changed = false
      if (!episode.title && input.title) { episode.title = input.title.slice(0, 300); changed = true }
      if (!episode.durationSec && input.durationSec && input.durationSec > 0) { episode.durationSec = input.durationSec; changed = true }
      if (!episode.transcriptUrl && input.transcriptUrl) { episode.transcriptUrl = input.transcriptUrl; changed = true }
      if (!episode.feedUrl && input.feedUrl) { episode.feedUrl = input.feedUrl; changed = true }
      if (changed) this.setMeta('episode', episode)
    }
    if (input.device) {
      const devices = new Set(this.meta<string[]>('devices', []))
      devices.add(input.device.slice(0, 64))
      this.setMeta('devices', [...devices].slice(-50))
    }
    if (this.meta('cancelled', false)) {
      // Imported again after a delete: resume whatever was cancelled; finished results were kept.
      this.setMeta('cancelled', false)
      for (const job of this.jobs()) {
        if (job.status !== 'cancelled') continue
        if (job.type === 'apify') this.sql.exec('DELETE FROM jobs WHERE id = ?', job.id)
        else this.putJob(job.id, job.type, { status: 'queued', next_at: 0 })
      }
    }
    this.bump()
    await this.scheduleSoon(0)
    return this.respondState(0, null)
  }

  private handleInterest(input: { device: string; active: boolean }): Response {
    const devices = new Set(this.meta<string[]>('devices', []))
    if (input.active) devices.add(input.device)
    else devices.delete(input.device)
    this.setMeta('devices', [...devices])
    if (!devices.size && !input.active) {
      // Nobody wants this episode any more: stop spending, keep finished results.
      this.setMeta('cancelled', true)
      for (const job of this.jobs()) {
        if (job.status === 'queued' || job.status === 'waiting' || job.status === 'running') {
          if (job.type === 'apify' && job.provider_run) this.ctx.waitUntil(abortRun(this.apifyConfig()!, job.provider_run).catch(() => {}))
          this.putJob(job.id, job.type, { status: 'cancelled' })
        }
      }
      this.bump()
    }
    return Response.json({ ok: true, devices: devices.size })
  }

  private async handlePlayhead(input: { t: number; since?: number; rev?: string }): Promise<Response> {
    if (Number.isFinite(input.t) && input.t >= 0) {
      this.setMeta('playhead', input.t)
      this.setMeta('playheadAt', Date.now())
    }
    if (!this.meta('cancelled', false)) {
      // The current line should not wait behind background batches.
      const urgent = this.nextTranslation(1)
      if (urgent) await this.runTranslation(urgent, 'urgent').catch(() => false)
      this.ensureLanes()
      await this.scheduleSoon(1_000)
    }
    return this.respondState(input.since ?? 0, input.rev ?? null)
  }

  /* --------------------------------------------------------------- the state */

  private progress(): EngineProgress {
    const status = this.meta<CaptionStatus>('captionStatus', 'discovering')
    const cues = this.cues()
    const done = this.translatedIds()
    let translated = 0
    for (const cue of cues) if (done.has(cue.id)) translated++
    const coverage = this.coverage()
    const ratio = coverage?.ratio ?? 0
    const finalCaptions = status === 'complete' || status === 'unaligned'
    let translation: TranslationStatus = this.meta<TranslationStatus>('translationStatus', 'waiting')
    if (!cues.length) translation = 'waiting'
    else if (translated >= cues.length && finalCaptions) translation = 'complete'
    else if (translation === 'complete') translation = 'running'
    const retryAt = this.meta<number>('retryAt', 0)
    return {
      captions: status,
      captionDetail: this.meta<string | undefined>('captionDetail', undefined),
      translation,
      translated,
      total: cues.length,
      episodeRatio: cues.length ? Math.min(finalCaptions ? 1 : ratio, ratio) * translated / cues.length : 0,
      ...(retryAt > Date.now() ? { retryAt } : {}),
    }
  }

  private respondState(since: number, clientRev: string | null): Response {
    const episode = this.episode()
    if (!episode) return Response.json({ error: 'not_found' }, { status: 404 })
    const info = this.revisionInfo()
    const rev = info?.rev ?? null
    const cues = this.cues()
    const ids = this.cueCache?.index ?? new Map<string, number>()
    // Deltas come from the in-memory line map (latest version per line), selected by chunk sequence.
    const latest = this.translations()
    const rows: Array<{ id: string; zh: string; seq: number }> = []
    for (const [id, t] of latest) if (t.seq > since && ids.has(id)) rows.push({ id, zh: t.zh, seq: t.seq })
    rows.sort((a, b) => a.seq - b.seq)
    const page = rows.slice(0, 6000)
    const translations = page.map(r => ({ id: r.id, zh: r.zh }))
    const seq = rows.length > 6000 ? page[page.length - 1].seq - 1 : Math.max(since, this.currentSeq())
    const state: EngineState & { cueDelta?: { added: EngineCue[]; removed: string[] }; more?: boolean } = {
      episodeId: episode.id,
      kind: episode.kind,
      title: episode.title,
      durationSec: episode.durationSec,
      revision: rev,
      cueCount: cues.length,
      coverage: info?.coverage ?? null,
      timed: info?.timed ?? true,
      source: info?.source ?? null,
      progress: this.progress(),
      seq,
      translations,
      updatedAt: this.updatedAt(),
      ...(rows.length > 6000 ? { more: true } : {}),
    }
    if (rev && clientRev !== rev) {
      const old = clientRev ? this.sql.exec<{ ids: string }>('SELECT ids FROM rev_ids WHERE rev = ?', clientRev).toArray()[0] : undefined
      if (old) {
        const before = new Set(old.ids.split(','))
        const added = cues.filter(c => !before.has(c.id))
        const now = new Set(cues.map(c => c.id))
        state.cueDelta = { added, removed: [...before].filter(id => !now.has(id)) }
      } else {
        state.cues = cues
      }
    }
    return new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })
  }

  /**
   * Admin-only fault injection used by the resilience tests (never reachable from the app).
   *   abort            — crash/evict this instance mid-work (storage survives, memory is lost)
   *   lose_lanes       — forget every lane registration, as if queue messages were lost
   *   apify_lost_run   — the next Apify start "loses" its run id, as if the response never arrived
   *   provider_outage  — the primary model fails with 503 for N minutes
   *   tiny_budget      — cap this episode's spend at almost nothing (on/off)
   */
  private async injectFault(input: { kind: string; on?: boolean; minutes?: number }): Promise<Response> {
    switch (input.kind) {
      case 'abort':
        setTimeout(() => this.ctx.abort('fault_injection'), 50)
        return Response.json({ ok: true })
      case 'lose_lanes':
        this.sql.exec('DELETE FROM lanes')
        return Response.json({ ok: true })
      case 'apify_lost_run':
        this.setMeta('fault:apifyLostRun', true)
        return Response.json({ ok: true })
      case 'provider_outage':
        this.setMeta('fault:outageUntil', Date.now() + (input.minutes ?? 2) * 60_000)
        return Response.json({ ok: true })
      case 'native_blocked':
        this.setMeta('fault:nativeBlocked', input.on !== false)
        return Response.json({ ok: true })
      case 'edit_cue': {
        // A publisher/source correction of one line: a new revision where only that line changes.
        const cues = this.cues()
        const info = this.revisionInfo()
        if (!cues.length || !info?.coverage) return Response.json({ error: 'no_captions' }, { status: 409 })
        const k = Math.floor(cues.length / 2)
        const edited = cues.map((c, i) => i === k ? { ...c, en: `${c.en.replace(/[.?!]$/, '')}, as corrected.` } : c)
        edited[k] = { ...edited[k], id: cueId(edited[k].start, edited[k].en) }
        this.commitRevision(edited, info.coverage, info.source, info.timed)
        await this.scheduleSoon(0)
        return Response.json({ ok: true, edited: edited[k].id, old: cues[k].id })
      }
      case 'tiny_budget':
        this.setMeta('budgetUsd', input.on === false ? null : 0.0001)
        await this.scheduleSoon(0)
        return Response.json({ ok: true })
      default:
        return Response.json({ error: 'unknown_fault' }, { status: 400 })
    }
  }

  /** Same probes as the Worker selftest, but from this Durable Object's location. */
  private async selftest(video: string | null) {
    const out: Record<string, unknown> = {}
    const provider = primaryProvider(this.env)
    if (provider) {
      try {
        const r = await chatStream(provider, '把英文翻译成中文。只输出 JSON Lines：{"i":1,"zh":"..."}', '{"target":[{"i":1,"en":"Good morning, everyone."}]}',
          { maxTokens: 80, signal: AbortSignal.timeout(30_000), onDelta: () => {} })
        out.provider = { ok: true, text: r.text.slice(0, 200), ms: r.totalMs }
      } catch (error) {
        out.provider = { ok: false, code: (error as ProviderError).code, status: (error as ProviderError).status }
      }
    }
    if (video && /^[A-Za-z0-9_-]{11}$/.test(video)) {
      const native = await fetchNativeYoutube(video, AbortSignal.timeout(12_000))
      out.native = { kind: native.kind, reason: 'reason' in native ? native.reason : undefined }
    }
    out.gate = await this.gateStub().snapshot()
    return out
  }

  private debug() {
    return {
      episode: this.episode(),
      captionStatus: this.meta('captionStatus', null),
      captionDetail: this.meta('captionDetail', null),
      translationStatus: this.meta('translationStatus', null),
      rev: this.meta('rev', null),
      cues: this.cues().length,
      translated: this.translatedIds().size,
      jobs: this.jobs().map(j => ({ ...j, payload: j.payload ? JSON.parse(j.payload) : null })),
      asr: this.sql.exec('SELECT status, COUNT(*) AS n FROM asr GROUP BY status').toArray(),
      fails: this.sql.exec('SELECT COUNT(*) AS n, MAX(attempts) AS maxAttempts, MIN(next_at) AS nextAt FROM fails').toArray()[0],
      failSample: this.sql.exec('SELECT cue_id, attempts, error FROM fails LIMIT 8').toArray(),
      lastMiss: this.meta('lastMiss', null),
      repairs: this.sql.exec('SELECT flag, done, COUNT(*) AS n FROM repairs GROUP BY flag, done').toArray(),
      lanes: this.sql.exec('SELECT * FROM lanes').toArray(),
      inflight: this.sql.exec('SELECT key, lane, lease_until FROM inflight').toArray(),
      costs: this.costs(),
      metrics: this.metrics(),
      glossary: this.glossary().length,
      sources: this.sql.exec('SELECT provider, created_at, coverage FROM sources').toArray(),
      storageGuardTrips: this.guard.trips,
      runningLanes: [...this.runningLanes],
    }
  }

  /* ------------------------------------------------------------ scheduling */

  private async scheduleSoon(delayMs: number) {
    const at = Date.now() + delayMs
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > at) await this.ctx.storage.setAlarm(at)
  }

  /** Cron compensation: re-arm a lost alarm and mark the index row as checked. */
  async kick(): Promise<void> {
    if (this.guard.tripped) return
    const episode = this.episode()
    if (!episode) return
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now())
    await this.env.DB.prepare('UPDATE episodes SET heartbeat_at = ? WHERE id = ?').bind(Date.now(), episode.id).run().catch(() => {})
  }

  async alarm(): Promise<void> {
    if (this.guard.tripped) {
      // Resume after the hold; the next spin (if any) trips the guard again with a longer hold.
      await this.ctx.storage.setAlarm(this.guard.trippedUntil + 1_000)
      return
    }
    if (!this.episode()) return
    await this.advance()
    // Keep a slow heartbeat while anything is unfinished; stop when idle.
    const next = this.nextWake()
    if (next === null) return
    // Each wake is a billed Durable Object request. Real schedules (Apify polling every few seconds,
    // lane hand-overs) stay well under 30 wakes a minute; more means nothing progresses, so slow down.
    const now = Date.now()
    this.wakes = this.wakes.filter(t => now - t < 60_000)
    this.wakes.push(now)
    await this.ctx.storage.setAlarm(this.wakes.length > ALARM_WAKES_PER_MINUTE ? Math.max(next, now + 15_000) : next)
  }

  private wakes: number[] = []

  private nextWake(): number | null {
    if (this.meta('cancelled', false)) return null
    const now = Date.now()
    const candidates: number[] = []
    for (const job of this.jobs()) {
      if (job.status === 'queued' || job.status === 'waiting') candidates.push(Math.max(now + 200, job.next_at))
      if (job.status === 'running') candidates.push(Math.max(now + 1_000, job.type === 'apify' && job.next_at ? job.next_at : job.lease_until))
    }
    // Work that is already due was handed to lanes by this pass; only future retry times need a wake.
    // (Waking "now" for due work that cannot start, e.g. still in flight, would loop every second.)
    const asr = this.sql.exec<{ next_at: number }>("SELECT MIN(next_at) AS next_at FROM asr WHERE status IN ('queued','retry')").toArray()[0]
    if (asr?.next_at !== null && asr?.next_at !== undefined) candidates.push(asr.next_at > now ? asr.next_at : now + 30_000)
    const progress = this.progress()
    if (progress.total && progress.translation !== 'complete') {
      const fail = this.sql.exec<{ next_at: number }>("SELECT MIN(next_at) AS next_at FROM fails WHERE next_at > ?", now).toArray()[0]
      candidates.push(now + 30_000)
      if (fail?.next_at) candidates.push(Math.max(now + 1_000, fail.next_at))
    }
    if (this.meta<number>('version', 0) !== this.meta<number>('indexedVersion', -1)) candidates.push(now + 3_000)
    return candidates.length ? Math.min(...candidates) : null
  }

  /** One pass over the pipeline. Re-entrant calls share the same pass. */
  private advance(): Promise<void> {
    if (!this.advancing) {
      this.advancing = this.advanceOnce().finally(() => { this.advancing = null })
    }
    return this.advancing
  }

  private async advanceOnce(): Promise<void> {
    const episode = this.episode()
    if (!episode || this.meta('cancelled', false)) {
      await this.syncIndex().catch(() => {})
      return
    }
    this.recoverLeases()
    try {
      if (episode.kind === 'youtube') await this.advanceYoutube(episode)
      else await this.advancePodcast(episode)
    } catch (error) {
      console.warn('advance failed', (error as Error)?.message)
    }
    this.maybeGlossary()
    // First lines should not wait for queue delivery of a lane.
    if (this.cues().length && !this.translatedIds().size && !this.inflight.size) {
      const first = this.nextTranslation(1)
      if (first) this.ctx.waitUntil(this.runTranslation(first, 'alarm').catch(() => false))
    }
    this.ensureLanes()
    this.runStarvedLane()
    this.updateTranslationStatus()
    await this.maybeArtifacts().catch(() => {})
    this.flushCounters()
    await this.syncIndex().catch(() => {})
  }

  private recoverLeases() {
    const now = Date.now()
    this.sql.exec('DELETE FROM lanes WHERE heartbeat < ?', now - LANE_HEARTBEAT_MS * 2)
    for (const job of this.jobs()) {
      if (job.status === 'running' && job.lease_until < now && job.type !== 'apify') {
        this.putJob(job.id, job.type, { status: 'queued', next_at: now })
      }
    }
    this.sql.exec("UPDATE asr SET status = 'queued' WHERE status = 'running' AND next_at < ?", now - 5 * 60_000)
    // Earlier versions marked windows failed when the daily Workers AI allocation ran out; they wait for the reset now.
    this.sql.exec("UPDATE asr SET status = 'retry', next_at = ? WHERE status = 'failed' AND error = 'quota'", afterDailyReset(now))
  }

  /* ---------------------------------------------------- captions: YouTube */

  private setCaptionStatus(status: CaptionStatus, detail?: string) {
    const prev = this.meta<CaptionStatus>('captionStatus', 'discovering')
    if (prev !== status || this.meta<string | undefined>('captionDetail', undefined) !== detail) {
      this.setMeta('captionStatus', status)
      this.setMeta('captionDetail', detail ?? null)
      this.bump()
    }
  }

  private captionsFinal(): boolean {
    const status = this.meta<CaptionStatus>('captionStatus', 'discovering')
    return status === 'complete' || status === 'no_captions'
  }

  /** Once captions are final, pending source retries are no longer useful. */
  private closeCaptionJobs() {
    for (const job of this.jobs()) {
      if (['native', 'apify', 'publisher', 'rss', 'asr_probe'].includes(job.type)
        && (job.status === 'queued' || job.status === 'waiting')) this.putJob(job.id, job.type, { status: 'done', error: 'superseded' })
    }
  }

  private async advanceYoutube(episode: EpisodeMeta) {
    if (this.captionsFinal()) { this.closeCaptionJobs(); return }
    const now = Date.now()
    const native = this.job('native')
    if (!native) this.putJob('native', 'native', { status: 'queued' })
    const nativeRow = this.job('native')!
    if ((nativeRow.status === 'queued' || nativeRow.status === 'waiting') && nativeRow.next_at <= now) {
      await this.runNative(episode)
    }
    await this.advanceApify(episode)
    await this.advancePublisherForYoutube(episode)
    this.deriveYoutubeStatus()
  }

  private async runNative(episode: EpisodeMeta) {
    const job = this.job('native')!
    this.putJob('native', 'native', { status: 'running', attempts: job.attempts + 1, lease_until: Date.now() + 30_000 })
    const started = Date.now()
    const attempt = () => fetchNativeYoutube(episode.videoId!, AbortSignal.timeout(12_000))
      .catch(() => ({ kind: 'error' as const, meta: null, reason: 'exception' }))
    const startApify = (reason: string) => {
      // Do not wait mechanically: Apify starts in parallel while the cheap path retries.
      this.requestApify(reason)
      this.ctx.waitUntil(this.advanceApify(episode).catch(() => {}))
    }
    const blockedByFault = this.meta('fault:nativeBlocked', false)
    let outcome = blockedByFault
      ? { kind: 'blocked' as const, meta: null, reason: 'injected' }
      : await Promise.race([attempt(), sleep(2_500).then(() => null)]) ?? null
    if (!outcome) {
      startApify('native_slow')
      outcome = await attempt()
    }
    // YouTube's bot check on shared edge IPs is intermittent; two quick retries usually pass.
    for (let retry = 0; retry < 2 && !blockedByFault && (outcome.kind === 'blocked' || outcome.kind === 'error'); retry++) {
      if (retry === 0) startApify(`native_${outcome.kind}`)
      await sleep(400)
      outcome = await attempt()
    }
    const metrics = this.metrics() as Record<string, unknown>
    metrics.nativeMs = Date.now() - started
    metrics.nativeOutcome = outcome.kind
    this.flushCounters()
    if (outcome.meta) this.learnMeta(outcome.meta)
    const payload = JSON.stringify({ outcome: outcome.kind, reason: 'reason' in outcome ? outcome.reason : undefined })
    if (outcome.kind === 'track') {
      const accepted = await this.acceptTrack(outcome.track, outcome.meta.durationSec || episode.durationSec)
      this.putJob('native', 'native', { status: 'done', completed_at: Date.now(), payload })
      if (accepted.suspectTruncated) this.requestApify('native_truncated')
      else this.cancelApify('native_complete')
      return
    }
    const attempts = job.attempts + 1
    if (outcome.kind === 'no_captions' || outcome.kind === 'unavailable') {
      this.putJob('native', 'native', { status: 'done', completed_at: Date.now(), payload, error: outcome.kind })
      // A second opinion from Apify is free for "no captions" rows on the primary actor.
      this.requestApify(`native_${outcome.kind}`)
      return
    }
    // blocked / error: this edge cannot reach YouTube right now — Apify takes over,
    // and the native path is retried later in case the block is temporary.
    this.requestApify(`native_${outcome.kind}`)
    this.putJob('native', 'native', attempts >= 3
      ? { status: 'failed', error: outcome.reason, payload }
      : { status: 'waiting', next_at: Date.now() + BACKOFF[Math.min(BACKOFF.length - 1, attempts + 1)], payload })
  }

  private learnMeta(meta: { title: string; author: string; durationSec: number; description: string }) {
    const episode = this.episode()!
    let changed = false
    if (meta.title && !episode.title) { episode.title = meta.title; changed = true }
    if (meta.author && !episode.author) { episode.author = meta.author; changed = true }
    if (meta.durationSec > 0 && Math.abs(meta.durationSec - episode.durationSec) > 1) { episode.durationSec = meta.durationSec; changed = true }
    if (meta.description && !episode.description) { episode.description = meta.description.slice(0, 5000); changed = true }
    if (changed) this.setMeta('episode', episode)
  }

  private apifyConfig(): ApifyConfig | null {
    const token = this.env.APIFY_API_TOKEN?.trim()
    if (!token) return null
    const base = this.env.PUBLIC_URL?.trim()
    const secret = this.env.APIFY_WEBHOOK_SECRET?.trim()
    return {
      token,
      webhookUrl: base && secret ? `${base.replace(/\/+$/, '')}/apify/webhook?secret=${encodeURIComponent(secret)}` : undefined,
      maxRunCostUsd: budgets(this.env).apifyRunUsd,
    }
  }

  private requestApify(reason: string) {
    if (!this.apifyConfig()) return
    const existing = this.jobs('apify')
    if (existing.some(j => j.status !== 'cancelled')) return
    const actor = apifyActors(this.env)[0]
    this.putJob('apify:0', 'apify', { status: 'queued', payload: JSON.stringify({ actor, reason, nonce: crypto.randomUUID() }) })
  }

  private cancelApify(reason: string) {
    for (const job of this.jobs('apify')) {
      if (job.status === 'queued') this.putJob(job.id, 'apify', { status: 'cancelled', error: reason })
      else if ((job.status === 'running' || job.status === 'waiting') && job.provider_run) {
        // Primary actor bills per delivered row; aborting before delivery avoids the charge.
        const config = this.apifyConfig()
        if (config) this.ctx.waitUntil(abortRun(config, job.provider_run))
        this.putJob(job.id, 'apify', { status: 'cancelled', error: reason })
      }
    }
  }

  private async advanceApify(episode: EpisodeMeta) {
    const config = this.apifyConfig()
    if (!config) return
    for (const job of this.jobs('apify')) {
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') continue
      if (job.next_at > Date.now() || this.busyJobs.has(job.id)) continue
      this.busyJobs.add(job.id)
      try { await this.stepApify(config, job, episode) } finally { this.busyJobs.delete(job.id) }
    }
  }

  private async stepApify(config: ApifyConfig, job: JobRow, episode: EpisodeMeta) {
    {
      const payload = JSON.parse(job.payload ?? '{}') as { actor: string; nonce: string; reason?: string; startedAt?: number; reservedUsd?: number }
      const actor = ACTORS[payload.actor]
      if (!actor) { this.putJob(job.id, 'apify', { status: 'failed', error: 'unknown_actor' }); return }
      let reservedNow = 0
      try {
        if (job.status === 'queued') {
          // A previous attempt may have started a run whose id was never saved.
          if (payload.startedAt) {
            const found = await findRunByNonce(config, actor, payload.nonce, payload.startedAt)
            if (found) {
              this.metrics().recoveredByNonce = (this.metrics().recoveredByNonce ?? 0) + 1
              this.putJob(job.id, 'apify', { status: 'running', provider_run: found.id, next_at: Date.now() + 2_000,
                payload: JSON.stringify({ ...payload, reservedUsd: 0 }) })
              return
            }
          }
          const budget = budgets(this.env)
          const reserve = await this.gateStub().reserve(`apify:${month()}`, budget.apifyRunUsd, budget.apifyMonthUsd)
          if (!reserve.ok) {
            this.putJob(job.id, 'apify', { status: 'failed', error: 'budget_exhausted' })
            this.setMeta('apifyBudget', 'exhausted')
            return
          }
          if ((this.costs().apifyUsd ?? 0) + budget.apifyRunUsd > budget.episodeUsd) {
            await this.gateStub().adjust(`apify:${month()}`, -budget.apifyRunUsd)
            this.putJob(job.id, 'apify', { status: 'failed', error: 'episode_budget' })
            return
          }
          reservedNow = budget.apifyRunUsd
          const slot = await this.gateStub().acquire('apify', gateConfig(this.env, 'apify'), 1)
          if (!slot.ok) {
            await this.gateStub().adjust(`apify:${month()}`, -budget.apifyRunUsd)
            reservedNow = 0
            this.putJob(job.id, 'apify', { status: 'queued', next_at: Date.now() + Math.max(2_000, slot.waitMs ?? 2_000) })
            return
          }
          ;(payload as { slot?: string }).slot = slot.lease
          payload.startedAt = Date.now()
          payload.reservedUsd = budget.apifyRunUsd
          // Persist the attempt BEFORE calling Apify, so a crash in between is recoverable by nonce.
          this.putJob(job.id, 'apify', { status: 'queued', attempts: job.attempts + 1, payload: JSON.stringify(payload) })
          const run = await startRun(config, actor, episode.videoId!, payload.nonce, episode.id)
          if (this.meta('fault:apifyLostRun', false)) {
            // Injected: the run started on Apify but its id never reached storage.
            this.setMeta('fault:apifyLostRun', false)
            const metrics = this.metrics()
            metrics.faultLostRunId = 1
            this.putJob(job.id, 'apify', { status: 'queued', next_at: Date.now() + 2_000 })
            return
          }
          this.putJob(job.id, 'apify', { status: 'running', provider_run: run.id, next_at: Date.now() + 3_000, lease_until: Date.now() + actor.timeoutSec * 1000 + 60_000 })
          this.addCost('apifyRuns', 1)
          return
        }
        // running/waiting: authoritative status from the API (webhook or poll)
        const run = await getRun(config, job.provider_run!)
        if (!isTerminal(run.status)) {
          const age = Date.now() - (payload.startedAt ?? Date.now())
          this.putJob(job.id, 'apify', { status: 'running', next_at: Date.now() + (age < 30_000 ? 3_000 : age < 120_000 ? 8_000 : 20_000) })
          return
        }
        await this.finishApify(job, payload, actor.id, run.status, run.defaultDatasetId, episode)
      } catch (error) {
        // A failed start is retried; the nonce lookup finds it if Apify accepted it anyway.
        if (reservedNow) await this.gateStub().adjust(`apify:${month()}`, -reservedNow).catch(() => {})
        const slot = (payload as { slot?: string }).slot
        if (reservedNow && slot) await this.gateStub().release('apify', gateConfig(this.env, 'apify'), slot, 'error').catch(() => {})
        if (reservedNow) this.putJob(job.id, 'apify', { payload: JSON.stringify({ ...payload, reservedUsd: 0 }) })
        const attempts = job.attempts + 1
        const retryable = (error as { retryable?: boolean }).retryable !== false
        this.putJob(job.id, 'apify', retryable && attempts < 6
          ? { status: job.status === 'queued' ? 'queued' : 'running', next_at: Date.now() + BACKOFF[Math.min(BACKOFF.length - 1, attempts)], error: String((error as Error).message) }
          : { status: 'failed', error: String((error as Error).message) })
      }
    }
  }

  private async finishApify(job: JobRow, payload: { actor: string; reservedUsd?: number; nonce: string; slot?: string }, actorId: string, status: string, datasetId: string, episode: EpisodeMeta) {
    const config = this.apifyConfig()!
    if (payload.slot) await this.gateStub().release('apify', gateConfig(this.env, 'apify'), payload.slot, 'ok').catch(() => {})
    const actor = ACTORS[actorId]
    const items = status === 'SUCCEEDED' ? await readDataset(config, datasetId) : []
    const result = summarizeItems(actor, items, episode.videoId!)
    // Charges settle shortly after the run; record what the API reports and reconcile the reservation.
    const run = await getRun(config, job.provider_run!).catch(() => null)
    const usd = run?.usageTotalUsd ?? 0
    this.addCost('apifyUsd', usd)
    await this.gateStub().adjust(`apify:${month()}`, usd - (payload.reservedUsd ?? 0)).catch(() => {})
    this.ctx.waitUntil(this.ledger('apify', actorId, usd, 'usd').catch(() => {}))
    if (items.length) {
      this.ctx.waitUntil(this.env.STORE.put(`engine/v1/${episode.id}/sources/apify-${job.provider_run}.json`, JSON.stringify(items)).then(() => {}).catch(() => {}))
    }
    const done = { status: 'done' as const, completed_at: Date.now(), error: `${status}:${result.kind}` }
    if (result.kind === 'track') {
      if (result.durationSec > 0 && !episode.durationSec) this.setMeta('episode', { ...episode, durationSec: result.durationSec })
      await this.acceptTrack(result.track, result.durationSec || episode.durationSec)
      this.putJob(job.id, 'apify', done)
      return
    }
    if (result.kind === 'no_captions' || result.kind === 'unavailable') {
      this.setMeta('apifyVerdict', result.kind)
      this.putJob(job.id, 'apify', done)
      return
    }
    // Actor-level failure: try the fallback actor once.
    this.putJob(job.id, 'apify', { status: 'failed', completed_at: Date.now(), error: `${status}:${result.reason}` })
    const actors = apifyActors(this.env)
    const next = actors[actors.indexOf(actorId) + 1]
    if (next && !this.jobs('apify').some(j => JSON.parse(j.payload ?? '{}').actor === next)) {
      this.putJob(`apify:${actors.indexOf(next)}`, 'apify', { status: 'queued', payload: JSON.stringify({ actor: next, reason: 'primary_failed', nonce: crypto.randomUUID() }) })
    }
  }

  private async handleApifyEvent(input: { nonce?: string; runId?: string }): Promise<Response> {
    for (const job of this.jobs('apify')) {
      const payload = JSON.parse(job.payload ?? '{}') as { nonce?: string }
      if (payload.nonce !== input.nonce) continue
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
        this.metrics().apifyDuplicateWebhooks = (this.metrics().apifyDuplicateWebhooks ?? 0) + 1
        return Response.json({ ok: true, duplicate: true })
      }
      this.metrics().apifyWebhooks = (this.metrics().apifyWebhooks ?? 0) + 1
      // Adopt the run id if the start response was lost; the API is re-read before trusting it.
      if (!job.provider_run && input.runId) this.putJob(job.id, 'apify', { provider_run: input.runId, status: 'running' })
      this.putJob(job.id, 'apify', { next_at: 0 })
      await this.advance()
      return Response.json({ ok: true })
    }
    return Response.json({ ok: false, error: 'unknown_nonce' }, { status: 404 })
  }

  private async advancePublisherForYoutube(episode: EpisodeMeta) {
    const status = this.meta<CaptionStatus>('captionStatus', 'discovering')
    if (status === 'complete' || !episode.description) return
    const nativeDone = this.job('native')?.status === 'done' || this.job('native')?.status === 'failed'
    if (!nativeDone && !this.meta('rev', null)) return
    if (this.job('publisher')) {
      const job = this.job('publisher')!
      if (job.status !== 'queued' || job.next_at > Date.now()) return
    }
    const candidates = discoverFromDescription(episode.description)
    if (!candidates.length) { if (!this.job('publisher')) this.putJob('publisher', 'publisher', { status: 'done', error: 'none' }); return }
    this.putJob('publisher', 'publisher', { status: 'running', lease_until: Date.now() + 60_000 })
    const reference = this.sql.exec<{ track: string }>('SELECT track FROM sources ORDER BY created_at DESC LIMIT 1').toArray()[0]
    for (const candidate of candidates) {
      const result = await fetchPublisher(candidate, {
        videoId: episode.videoId, durationSec: episode.durationSec,
        reference: reference ? (JSON.parse(reference.track) as SourceTrack).cues : undefined, signal: AbortSignal.timeout(20_000),
      }).catch(() => null)
      if (result?.timed) {
        await this.acceptTrack(result.track, episode.durationSec)
        this.putJob('publisher', 'publisher', { status: 'done', completed_at: Date.now(), payload: JSON.stringify({ adapter: result.adapter, url: result.url }) })
        return
      }
    }
    const job = this.job('publisher')!
    this.putJob('publisher', 'publisher', job.attempts >= 2
      ? { status: 'done', error: 'not_verified' }
      : { status: 'queued', attempts: job.attempts + 1, next_at: Date.now() + 10 * 60_000 })
  }

  private deriveYoutubeStatus() {
    const rev = this.meta<string | null>('rev', null)
    const coverage = this.coverage()
    const jobs = this.jobs()
    const pending = jobs.filter(j => j.status === 'queued' || j.status === 'running' || j.status === 'waiting')
    if (rev && coverage && !coverage.missing.length) return this.setCaptionStatus('complete')
    if (rev && coverage) {
      return this.setCaptionStatus('partial', pending.length ? 'repairing' : `${Math.round(coverage.ratio * 100)}%`)
    }
    const native = this.job('native')
    const nativeOutcome = native?.payload ? (JSON.parse(native.payload) as { outcome?: string }).outcome : undefined
    const verdict = this.meta<string | null>('apifyVerdict', null)
    if (pending.length) {
      const waiting = pending.every(j => j.next_at > Date.now())
      return this.setCaptionStatus(waiting ? 'retrying' : 'discovering')
    }
    if (verdict === 'no_captions' || (nativeOutcome === 'no_captions' && !this.apifyConfig())) return this.setCaptionStatus('no_captions')
    if (verdict === 'unavailable' || nativeOutcome === 'unavailable') return this.setCaptionStatus('unavailable', 'video_unavailable')
    if (nativeOutcome === 'no_captions') return this.setCaptionStatus('no_captions', 'unconfirmed')
    // Everything failed for now: temporarily inaccessible, not "no captions". Retry later.
    this.setCaptionStatus('unavailable', 'temporarily_inaccessible')
    const retries = this.meta('sourceRetries', 0)
    if (retries < 8) {
      this.setMeta('sourceRetries', retries + 1)
      const delay = Math.min(6 * 3600_000, 15 * 60_000 * 2 ** retries)
      this.putJob('native', 'native', { status: 'waiting', next_at: Date.now() + delay, attempts: 0 })
      for (const job of this.jobs('apify')) this.sql.exec('DELETE FROM jobs WHERE id = ?', job.id)
    }
  }

  /* ---------------------------------------------------- captions: podcasts */

  private async advancePodcast(episode: EpisodeMeta) {
    if (this.captionsFinal()) { this.closeCaptionJobs(); return }
    const now = Date.now()
    if (!this.job('rss')) this.putJob('rss', 'rss', { status: 'queued' })
    const rss = this.job('rss')!
    if (rss.status === 'queued' && rss.next_at <= now) await this.runRss(episode)
    const rssDone = ['done', 'failed'].includes(this.job('rss')!.status)
    const status = this.meta<CaptionStatus>('captionStatus', 'discovering')
    if (rssDone && status !== 'complete' && episode.audioUrl) await this.advanceAsr(episode)
    this.derivePodcastStatus()
  }

  private async runRss(episode: EpisodeMeta) {
    const job = this.job('rss')!
    this.putJob('rss', 'rss', { status: 'running', attempts: job.attempts + 1, lease_until: Date.now() + 60_000 })
    try {
      let transcriptUrl = episode.transcriptUrl
      if (!transcriptUrl && episode.feedUrl && episode.audioUrl && episode.feedUrl !== episode.audioUrl) {
        const feed = await fetchPublicHttpUrl(episode.feedUrl, { headers: { 'User-Agent': 'DailyListeningPodcastClient/2.0' }, signal: AbortSignal.timeout(15_000) })
        if (feed.ok) {
          const xml = (await feed.text()).slice(0, 8_000_000)
          const parsed = parseRssOrAtomXml(xml, episode.feedUrl)
          transcriptUrl = parsed?.episodes.find(e => e.audioUrl.trim() === episode.audioUrl!.trim())?.transcriptUrl
          if (transcriptUrl) this.setMeta('episode', { ...episode, transcriptUrl })
        } else await feed.body?.cancel().catch(() => {})
      }
      if (!transcriptUrl) {
        this.putJob('rss', 'rss', { status: 'done', completed_at: Date.now(), error: 'no_transcript' })
        return
      }
      const result = await fetchPublisher({ adapter: 'rss', url: transcriptUrl }, { durationSec: episode.durationSec, signal: AbortSignal.timeout(20_000) })
      if (!result) {
        this.putJob('rss', 'rss', job.attempts + 1 >= 3
          ? { status: 'failed', error: 'transcript_unusable' }
          : { status: 'queued', next_at: Date.now() + BACKOFF[job.attempts + 1] })
        return
      }
      await this.acceptTrack(result.track, episode.durationSec)
      this.putJob('rss', 'rss', { status: 'done', completed_at: Date.now(), payload: JSON.stringify({ url: transcriptUrl, timed: result.timed }) })
    } catch {
      this.putJob('rss', 'rss', job.attempts + 1 >= 4
        ? { status: 'failed', error: 'fetch_failed' }
        : { status: 'queued', next_at: Date.now() + BACKOFF[job.attempts + 1] })
    }
  }

  private async advanceAsr(episode: EpisodeMeta) {
    let map = this.meta<AudioMap | null>('mp3', null)
    if (!map) {
      // Reopen legacy format failures once (v2); v3 also retries old terminal host failures
      // now that validated redirect targets can be refreshed. Never delete imported captions.
      const probeVersion = this.meta<number>('asrProbeVersion', 0)
      if (probeVersion < 3) {
        const previous = this.job('asr_probe')
        if (previous?.status === 'failed' && (previous.error === 'source_error'
          || (probeVersion < 2 && ['unsupported_format', 'range_unsupported'].includes(previous.error ?? '')))) {
          this.putJob('asr_probe', 'asr_probe', { status: 'queued', attempts: 0, next_at: Date.now(), error: null })
        }
        this.setMeta('asrProbeVersion', 3)
      }
      const probe = this.job('asr_probe') ?? (this.putJob('asr_probe', 'asr_probe', { status: 'queued' }), this.job('asr_probe')!)
      if (probe.status !== 'queued' || probe.next_at > Date.now()) return
      try {
        map = await probeAudio(episode.audioUrl!, (u, init) => fetchPublicHttpUrl(u, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) }, undefined, 10))
        this.setMeta('mp3', map)
        if (!episode.durationSec || Math.abs(episode.durationSec - map.durationSec) > 5) {
          this.setMeta('episode', { ...episode, durationSec: Math.round(map.durationSec) })
        }
        this.putJob('asr_probe', 'asr_probe', { status: 'done', completed_at: Date.now() })
      } catch (error) {
        const code = error instanceof AsrError ? error.code : 'source_error'
        const retryable = error instanceof AsrError ? error.retryable : true
        // Transient audio-host errors keep retrying with long backoff; format limits are final.
        this.putJob('asr_probe', 'asr_probe', retryable && probe.attempts < 10
          ? { status: 'queued', attempts: probe.attempts + 1, next_at: Date.now() + BACKOFF[Math.min(BACKOFF.length - 1, probe.attempts + 1)], error: code }
          : { status: 'failed', error: code })
        return
      }
    }
    // Plan windows for whatever is still missing (idempotent: primary key is the window start).
    const coverage = this.coverage() ?? { missing: [{ start: 0, end: map.durationSec }] } as EngineCoverage
    const missing = coverage.missing.length || this.meta('rev', null) ? coverage.missing : [{ start: 0, end: map.durationSec }]
    const playhead = this.meta<number>('playhead', 0)
    for (const w of planWindows(missing, playhead, map.kind === 'container' ? 90 : undefined)) {
      this.sql.exec("INSERT INTO asr (start, end, status) VALUES (?, ?, 'queued') ON CONFLICT(start) DO NOTHING", Math.round(w.start * 100) / 100, Math.round(w.end * 100) / 100)
    }
  }

  private derivePodcastStatus() {
    const coverage = this.coverage()
    const row = this.currentRevision()
    const asr = this.sql.exec<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM asr GROUP BY status').toArray()
    const asrPending = asr.filter(r => r.status === 'queued' || r.status === 'running' || r.status === 'retry').reduce((n, r) => n + r.n, 0)
    if (row && coverage && !coverage.missing.length && row.timed === 1) return this.setCaptionStatus('complete')
    if (asrPending) {
      const waitingQuota = this.sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM asr WHERE status = 'retry' AND error IN ('quota', 'asr_budget')").toArray()[0]?.n ?? 0
      // Every remaining window waits for tomorrow's ASR allocation: say so instead of "processing".
      if (waitingQuota === asrPending) return this.setCaptionStatus('rate_limited', 'asr_quota')
      return this.setCaptionStatus('asr_processing', coverage ? `${Math.round(coverage.ratio * 100)}%` : undefined)
    }
    if (row && row.timed === 0) return this.setCaptionStatus('unaligned')
    const probe = this.job('asr_probe')
    const rss = this.job('rss')
    if (row && coverage) return this.setCaptionStatus('partial', probe?.error ?? `${Math.round(coverage.ratio * 100)}%`)
    if (rss && (rss.status === 'queued' || rss.status === 'running') || probe?.status === 'queued') return this.setCaptionStatus('discovering')
    const failedAsr = asr.find(r => r.status === 'failed')
    if (probe?.status === 'failed') return this.setCaptionStatus('unavailable', probe.error ?? 'audio_unreadable')
    if (failedAsr) return this.setCaptionStatus('failed', 'asr_failed')
    this.setCaptionStatus('discovering')
  }

  /* ------------------------------------------------------ accepting tracks */

  /**
   * Validate + normalize a source track and merge it into the current revision.
   * Better sources replace worse ones; ASR windows only fill missing intervals.
   */
  private async acceptTrack(track: SourceTrack, durationSec: number): Promise<{ suspectTruncated: boolean }> {
    const episode = this.episode()!
    const duration = durationSec || episode.durationSec || null
    const assessment = assessTrack(track, duration)
    if (!track.cues.length) return { suspectTruncated: false }
    const cues = track.timed ? segmentSentences(track.cues, track.src) : untimedCues(track.cues.map(c => c.text), track.src)
    if (!cues.length) return { suspectTruncated: false }
    const existing = this.currentRevision()
    const existingCoverage = existing ? JSON.parse(existing.coverage) as EngineCoverage : null
    const full = (d: number): EngineCoverage => ({ durationSec: d, covered: [{ start: 0, end: d }], missing: [], ratio: 1 })
    // Two independent whole tracks ending at the same place prove a silent/music tail, not truncation.
    let agreed = false
    if (assessment.suspectTruncated && duration) {
      const end = assessment.coverage.covered.at(-1)?.end ?? -1
      agreed = this.sql.exec<{ provider: string; coverage: string }>('SELECT provider, coverage FROM sources').toArray()
        .some(r => r.provider !== track.provider && Math.abs(((JSON.parse(r.coverage) as EngineCoverage).covered.at(-1)?.end ?? 0) - end) < 5)
      if (agreed) assessment.coverage = full(duration)
    }
    let nextCues: EngineCue[]
    let coverage: EngineCoverage
    let source = track.provider
    if (track.src === 'asr' && existing && existing.timed === 1) {
      nextCues = mergeCueLists(this.cues(), cues)
      coverage = combineCoverage([existingCoverage!, assessment.coverage], duration)
      source = existing.source.includes('whisper') ? existing.source : `${existing.source}+whisper`
    } else if (existing && existingCoverage) {
      const better = this.betterSource(track, assessment.coverage, existing, existingCoverage)
      if (!better) {
        this.saveSource(track, assessment.coverage)
        if (agreed && existingCoverage.missing.length && duration) {
          this.sql.exec('UPDATE revs SET coverage = ? WHERE rev = ?', JSON.stringify(full(duration)), existing.rev)
          this.coverageCache = null
          this.bump()
        }
        return { suspectTruncated: assessment.suspectTruncated && !agreed }
      }
      nextCues = cues
      coverage = assessment.coverage
    } else {
      nextCues = cues
      coverage = assessment.coverage
    }
    this.saveSource(track, assessment.coverage)
    this.commitRevision(nextCues, coverage, source, track.timed)
    return { suspectTruncated: assessment.suspectTruncated && !agreed && coverage.missing.length > 0 }
  }

  private betterSource(track: SourceTrack, coverage: EngineCoverage, existing: RevisionRow, existingCoverage: EngineCoverage): boolean {
    if (!track.timed && existing.timed === 1) return false
    if (track.timed && existing.timed === 0) return true
    if (coverage.ratio > existingCoverage.ratio + 0.01) return true
    if (coverage.ratio < existingCoverage.ratio - 0.01) return false
    const rank = (p: string) => p.includes('whisper') ? 0 : p === 'lexfridman' || p === 'rss' ? 2 : 3
    // Equal coverage: keep the current revision (stable cue ids, existing translations).
    return rank(track.provider) > rank(existing.source) && existing.source.includes('whisper')
  }

  private saveSource(track: SourceTrack, coverage: EngineCoverage) {
    this.sql.exec(`INSERT INTO sources (provider, created_at, coverage, track) VALUES (?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET created_at = excluded.created_at, coverage = excluded.coverage, track = excluded.track`,
    track.provider, Date.now(), JSON.stringify(coverage), JSON.stringify({ ...track, cues: track.src === 'asr' ? [] : track.cues }))
  }

  private commitRevision(cues: EngineCue[], coverage: EngineCoverage, source: string, timed: boolean) {
    const rev = revisionOf(cues)
    if (rev === this.meta('rev', null)) return
    const now = Date.now()
    this.sql.exec(`INSERT INTO revs (rev, created_at, source, coverage, cues, timed) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(rev) DO UPDATE SET coverage = excluded.coverage, source = excluded.source`,
    rev, now, source, JSON.stringify(coverage), JSON.stringify(cues), timed ? 1 : 0)
    this.sql.exec('INSERT INTO rev_ids (rev, created_at, ids) VALUES (?, ?, ?) ON CONFLICT(rev) DO NOTHING', rev, now, cues.map(c => c.id).join(','))
    // Keep the full cue body only for the current and previous revision; id lists for delta sync.
    this.sql.exec('DELETE FROM revs WHERE rev NOT IN (SELECT rev FROM revs ORDER BY created_at DESC LIMIT 2)')
    this.sql.exec('DELETE FROM rev_ids WHERE rev NOT IN (SELECT rev FROM rev_ids ORDER BY created_at DESC LIMIT 40)')
    this.setMeta('rev', rev)
    this.cueCache = null
    this.coverageCache = null
    const metrics = this.metrics() as Record<string, unknown>
    if (!metrics.firstCaptionsAt) metrics.firstCaptionsAt = now
    metrics.captionsUpdatedAt = now
    this.flushCounters()
    this.bump()
    const episode = this.episode()!
    this.ctx.waitUntil(this.env.STORE.put(`engine/v1/${episode.id}/captions/${rev}.json`,
      JSON.stringify({ episodeId: episode.id, rev, source, coverage, cues })).then(() => {}).catch(() => {}))
  }

  /* -------------------------------------------------------------- glossary */

  private maybeGlossary() {
    const cues = this.cues()
    if (cues.length < 120 || this.job('glossary')) return
    this.putJob('glossary', 'glossary', { status: 'queued' })
    this.ctx.waitUntil(this.runGlossary().catch(() => {}))
  }

  private async runGlossary() {
    const provider = primaryProvider(this.env) ?? fallbackProvider(this.env)
    if (!provider) return
    const episode = this.episode()!
    const terms = glossaryCandidates(this.cues(), episode.title)
    if (terms.length < 3) { this.putJob('glossary', 'glossary', { status: 'done', error: 'few_terms' }); return }
    this.putJob('glossary', 'glossary', { status: 'running', lease_until: Date.now() + 90_000 })
    const lease = await this.acquire(provider, 1, 20_000)
    if (!lease) { this.putJob('glossary', 'glossary', { status: 'failed', error: 'gate' }); return }
    const { system, user } = glossaryPrompt(episode.title, terms)
    let outcome: GateOutcome = 'ok'
    try {
      const result = await chatStream(provider, system, user, { maxTokens: 1800, signal: AbortSignal.timeout(60_000), onDelta: () => {} })
      const entries = parseGlossary(result.text, terms)
      for (const e of entries) this.sql.exec('INSERT INTO glossary (en, zh) VALUES (?, ?) ON CONFLICT(en) DO NOTHING', e.en, e.zh)
      this.glossaryCache = null
      this.recordTokens(provider, result.promptTokens || Math.ceil(user.length / 4), result.completionTokens || Math.ceil(result.text.length), result.costUsd)
      this.putJob('glossary', 'glossary', { status: 'done', completed_at: Date.now(), payload: JSON.stringify({ terms: terms.length, entries: entries.length }) })
    } catch (error) {
      outcome = error instanceof ProviderError && error.code === 'rate_limit' ? 'rate_limit' : 'error'
      this.putJob('glossary', 'glossary', { status: 'failed', error: String((error as Error).message) })
    } finally {
      await this.release(provider, lease, outcome, {})
    }
  }

  /* ----------------------------------------------------------- translation */

  private repairs(): Set<string> {
    if (!this.repairCache) {
      this.repairCache = new Set(this.sql.exec<{ cue_id: string }>('SELECT cue_id FROM repairs WHERE done = 0').toArray().map(r => r.cue_id))
    }
    return this.repairCache
  }

  private fails(): Map<string, number> {
    if (!this.failCache) {
      const rows = this.sql.exec<{ cue_id: string; next_at: number; attempts: number }>('SELECT cue_id, next_at, attempts FROM fails').toArray()
      this.failCache = new Map(rows.map(r => [r.cue_id, r.next_at]))
      for (const r of rows) this.failAttempts.set(r.cue_id, r.attempts)
    }
    return this.failCache
  }

  private eligible = (id: string): boolean => {
    if (this.translatedIds().has(id) || this.inflight.has(id)) return false
    const next = this.fails().get(id)
    return next === undefined || next <= Date.now()
  }

  private nextTranslation(maxPriority?: Priority): WorkItem | null {
    const cues = this.cues()
    if (!cues.length || this.paused()) return null
    // Last reported position from any device; without a player the order is simply from the start.
    const playhead = this.meta<number | null>('playhead', null)
    // Spread short episodes over the available parallel slots instead of a few big batches.
    let remainingChars = 0
    const done = this.translatedIds()
    for (const cue of cues) if (!done.has(cue.id)) remainingChars += cue.en.length
    const maxChars = num(this.env.BACKGROUND_BATCH_CHARS, 2500, 400, 6000)
    const backgroundChars = Math.round(Math.min(maxChars, Math.max(700, remainingChars / 12)))
    const plan = selectBatch({ cues, eligible: this.eligible, playhead, maxPriority, backgroundChars })
    if (plan) {
      // Lines that already failed go out in small batches (isolate the problem line).
      const attempts = this.failAttempts.get(plan.cueIds[0]) ?? 0
      if (attempts >= 2) plan.cueIds = plan.cueIds.slice(0, attempts >= 4 ? 1 : 3)
      return { kind: 'translate', plan, key: `t:${plan.cueIds[0]}` }
    }
    if (maxPriority !== undefined && maxPriority < 4) return null
    // P4: targeted repair of flagged lines once the episode is otherwise translated.
    const now = Date.now()
    const repair = [...this.repairs()].filter(id => {
      if (!this.cueCache?.index.has(id) || this.inflight.has(id)) return false
      // A repair that keeps failing keeps its first (flagged) translation.
      if ((this.failAttempts.get(id) ?? 0) >= 3) {
        this.sql.exec('UPDATE repairs SET done = 1 WHERE cue_id = ?', id)
        this.repairs().delete(id)
        return false
      }
      const next = this.fails().get(id)
      return next === undefined || next <= now
    }).slice(0, 12)
    if (repair.length) {
      const index = this.cueCache!.index
      const sorted = repair.sort((a, b) => index.get(a)! - index.get(b)!)
      return {
        kind: 'repair', key: `r:${sorted[0]}`,
        plan: { priority: 4, cueIds: sorted.slice(0, 8), firstIndex: index.get(sorted[0])!, lastIndex: index.get(sorted[Math.min(7, sorted.length - 1)])!, chars: 0 },
      }
    }
    return null
  }

  private nextAsr(): WorkItem | null {
    const map = this.meta<AudioMap | null>('mp3', null)
    if (!map) return null
    const playhead = this.meta<number>('playhead', 0)
    const rows = this.sql.exec<{ start: number; end: number }>(
      "SELECT start, end FROM asr WHERE status IN ('queued','retry') AND next_at <= ? ORDER BY start", Date.now()).toArray()
      .filter(r => !this.asrInflight.has(r.start))
    if (!rows.length) return null
    rows.sort((a, b) => {
      const da = a.end < playhead ? 1e9 + a.start : Math.max(0, a.start - playhead)
      const db = b.end < playhead ? 1e9 + b.start : Math.max(0, b.start - playhead)
      return da - db
    })
    return { kind: 'asr', window: rows[0], key: `a:${rows[0].start}` }
  }

  private updateTranslationStatus() {
    const cues = this.cues()
    if (!cues.length) return
    const done = this.translatedIds()
    const remaining = cues.filter(c => !done.has(c.id)).length
    let status: TranslationStatus
    if (!remaining) status = this.captionsFinal() || this.meta<string>('captionStatus', '') === 'unaligned' ? 'complete' : 'running'
    else if (!primaryProvider(this.env) && !fallbackProvider(this.env)) status = 'paused'
    else if (this.meta<number>('retryAt', 0) > Date.now()) status = 'rate_limited'
    else if (this.meta<string | null>('pauseReason', null)) status = 'paused'
    else status = 'running'
    if (status !== this.meta('translationStatus', null)) {
      this.setMeta('translationStatus', status)
      if (status === 'complete') {
        const metrics = this.metrics() as Record<string, unknown>
        metrics.translationDoneAt = Date.now()
        this.flushCounters()
      }
      this.bump()
    }
  }

  /** Ensure enough parallel lanes are running for the remaining work. */
  private ensureLanes() {
    if (this.meta('cancelled', false) || this.paused()) return
    const cues = this.cues()
    // Count work that is runnable now; lines in backoff are resumed by the alarm, not by idle lanes.
    const remaining = cues.filter(c => this.eligible(c.id)).length
    const asrPending = (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM asr WHERE status IN ('queued','retry') AND next_at <= ?", Date.now()).toArray()[0]?.n ?? 0)
    const repairs = [...this.repairs()].filter(id => !this.inflight.has(id) && (this.fails().get(id) ?? 0) <= Date.now()).length
    if (!remaining && !asrPending && !repairs) return
    const maxLanes = num(this.env.MAX_LANES, 4, 1, 8)
    const concurrency = num(this.env.LANE_CONCURRENCY, 5, 1, 6)
    let chars = 0
    for (const cue of cues) if (this.eligible(cue.id)) chars += cue.en.length
    const batches = Math.ceil(chars / Math.min(num(this.env.BACKGROUND_BATCH_CHARS, 2500, 400, 6000), Math.max(700, chars / 12)))
    const desired = Math.min(maxLanes, Math.max(1, Math.ceil(batches / concurrency) + (asrPending ? 1 : 0)))
    const now = Date.now()
    // A lane runs inside this instance, so running lanes are known in memory. Stored rows stand for
    // queue messages not delivered yet; they count for 90 s after registration (heartbeat = registration + 30 s).
    const pending = this.sql.exec<{ lane: string }>('SELECT lane FROM lanes WHERE heartbeat > ?', now - LANE_HEARTBEAT_MS).toArray()
      .filter(row => !this.runningLanes.has(row.lane)).length
    const active = this.runningLanes.size + pending
    for (let k = active; k < desired; k++) {
      const lane = `l${now.toString(36)}${k}`
      // Pre-register so a burst of calls does not over-provision while the message is queued.
      this.sql.exec('INSERT INTO lanes (lane, heartbeat) VALUES (?, ?)', lane, now + 30_000)
      const episode = this.episode()!
      this.ctx.waitUntil(this.env.LANES.send({ episodeId: episode.id, lane }).catch(() => {
        // Queue unavailable: run the lane here so work never depends on a single component.
        return this.runLane(lane)
      }))
    }
  }

  /** A lane keeps up to LANE_CONCURRENCY batches in flight until work runs out or the wall budget ends. */
  async runLane(lane: string): Promise<{ processed: number }> {
    if (this.guard.tripped || !this.episode() || this.meta('cancelled', false)) return { processed: 0 }
    // Queue delivery is at-least-once. A redelivered message for a lane that is running here, has
    // finished, or was replaced after its registration expired must not start another loop.
    const registered = this.sql.exec('SELECT 1 AS x FROM lanes WHERE lane = ?', lane).toArray().length > 0
    if (this.runningLanes.has(lane) || !registered) {
      this.metrics().duplicateLanes = (this.metrics().duplicateLanes ?? 0) + 1
      return { processed: 0 }
    }
    this.runningLanes.add(lane)
    try {
      return await this.laneLoop(lane)
    } finally {
      this.runningLanes.delete(lane)
    }
  }

  /**
   * Queue consumers are shared by every episode, so under load a lane message can wait minutes.
   * If no lane runs here and a registered lane has waited 30 s, the alarm runs that lane itself
   * (its message, when delivered later, is then recognized as a duplicate).
   */
  private runStarvedLane() {
    if (this.runningLanes.size || this.guard.tripped || this.meta('cancelled', false) || this.paused()) return
    const row = this.sql.exec<{ lane: string }>('SELECT lane FROM lanes WHERE heartbeat <= ? ORDER BY heartbeat LIMIT 1', Date.now()).toArray()[0]
    if (!row) return
    this.metrics().inlineLanes = (this.metrics().inlineLanes ?? 0) + 1
    this.ctx.waitUntil(this.runLane(row.lane).catch(() => ({ processed: 0 })))
  }

  private async laneLoop(lane: string): Promise<{ processed: number }> {
    const deadline = Date.now() + LANE_WALL_MS
    const concurrency = num(this.env.LANE_CONCURRENCY, 5, 1, 6)
    const tasks = new Set<Promise<void>>()
    let processed = 0
    let idleRounds = 0
    let deferred = 0
    let rounds = 0
    // No stored heartbeat while running: a lane lives inside this instance, so memory knows it is running.
    while (Date.now() < deadline && !this.guard.tripped && !this.meta('cancelled', false)) {
      // Safety net: a real round waits seconds on a provider, so thousands of rounds mean a spin.
      // Storage reads are metered per row on the shared account quota; stop and let the alarm resume.
      if (++rounds > LANE_MAX_ROUNDS) {
        console.warn('lane round cap reached', lane, processed)
        break
      }
      // Work that keeps being deferred (budget, gate) must not spin: back off, then hand over to the alarm.
      if (deferred >= 3) {
        if (deferred >= 12 || this.paused()) break
        await sleep(5_000)
      }
      while (tasks.size < concurrency) {
        const item = this.nextAsr() ?? this.nextTranslation()
        if (!item) break
        const task = (item.kind === 'asr' ? this.runAsr(item, lane) : this.runTranslation(item, lane))
          .then(made => { processed++; deferred = made ? 0 : deferred + 1 }, () => { deferred++ })
          .finally(() => { tasks.delete(task) })
        tasks.add(task)
      }
      if (!tasks.size) {
        // Work may become eligible after a short backoff; otherwise the alarm resumes later.
        if (++idleRounds > 3) break
        await sleep(2_000)
        continue
      }
      idleRounds = 0
      await Promise.race(tasks)
    }
    await Promise.allSettled([...tasks])
    this.flushCounters(true)
    this.sql.exec('DELETE FROM lanes WHERE lane = ?', lane)
    this.runningLanes.delete(lane)
    this.updateTranslationStatus()
    // Continuation: hand over to a fresh lane instead of exceeding the invocation wall time.
    this.ensureLanes()
    await this.scheduleSoon(5_000)
    return { processed }
  }

  private gateStub() {
    return this.env.GATE.get(this.env.GATE.idFromName('global'))
  }

  /** One gate RPC per acquisition: the gate queues the caller by priority instead of being polled. */
  private async acquire(provider: ProviderSpec, priority: number, maxWaitMs: number): Promise<string | null> {
    const started = Date.now()
    const config = gateConfig(this.env, provider.gate)
    const owner = this.episode()?.id ?? this.ctx.id.toString()
    const result = await this.gateStub().acquireWait(provider.gate, config, priority, maxWaitMs, owner).catch(() => null)
    if (result?.ok) {
      const metrics = this.metrics()
      metrics.peakInflight = Math.max(metrics.peakInflight ?? 0, result.inflight)
      metrics.peakLimit = Math.max(metrics.peakLimit ?? 0, result.limit)
      metrics.gateWaitMs = (metrics.gateWaitMs ?? 0) + (Date.now() - started)
      this.flushCounters()
      return result.lease!
    }
    if (result?.reason === 'cooldown') this.setMeta('retryAt', Date.now() + (result.waitMs || 1000))
    else if (!result) await sleep(1_000)
    return null
  }

  private async release(provider: ProviderSpec, lease: string, outcome: GateOutcome, detail: { ms?: number; chars?: number; retryAfterMs?: number }) {
    await this.gateStub().release(provider.gate, gateConfig(this.env, provider.gate), lease, outcome, detail).catch(() => {})
  }

  private recordTokens(provider: ProviderSpec, input: number, output: number, reportedUsd?: number | null) {
    const price = provider.kind === 'workers-ai' ? PRICE['workers-ai'] : PRICE.ling
    this.addCost(`${provider.gate}:in`, input)
    this.addCost(`${provider.gate}:out`, output)
    this.addCost(`${provider.gate}:requests`, 1)
    // Ling reports the billed cost per request; otherwise estimate from list prices.
    this.addCost('aiUsd', typeof reportedUsd === 'number' ? reportedUsd : input / 1e6 * price.input + output / 1e6 * price.output)
    this.tokenBuffer += input + output
    this.flushCounters()
  }

  /** Budget pause: record why, stop lanes, and re-check about once a minute (no busy retrying). */
  private pause(reason: string) {
    this.setMeta('pauseReason', reason)
    this.setMeta('pausedAt', Date.now())
    this.updateTranslationStatus()
  }

  private paused(): boolean {
    return Boolean(this.meta<string | null>('pauseReason', null)) && Date.now() - this.meta<number>('pausedAt', 0) < 60_000
  }

  private async chooseProvider(priority: number, stubborn = false): Promise<{ provider: ProviderSpec; fallback: boolean } | null> {
    const primary = primaryProvider(this.env)
    const fallback = fallbackProvider(this.env)
    const limits = budgets(this.env)
    const episodeCap = this.meta<number | null>('budgetUsd', null) ?? limits.episodeUsd
    if ((this.costs().aiUsd ?? 0) + (this.costs().apifyUsd ?? 0) > episodeCap) {
      this.pause('episode_budget')
      return null
    }
    const tokensToday = await this.gateStub().budget(`tokens:${today()}`)
    if (limits.tokensPerDay > 0 && tokensToday > limits.tokensPerDay) {
      this.pause('daily_token_budget')
      return null
    }
    if (this.meta('pauseReason', null)) {
      this.setMeta('pauseReason', null)
      this.updateTranslationStatus()
    }
    const primaryBroken = this.meta<number>('primaryBrokenUntil', 0) > Date.now()
    const urgentFallback = (priority <= 1 && this.consecutivePrimaryFailures >= 2) || stubborn
    if (primary && !primaryBroken && !urgentFallback) return { provider: primary, fallback: false }
    if (fallback) return { provider: fallback, fallback: true }
    return primary ? { provider: primary, fallback: false } : null
  }

  /** Resolves true when a provider call was made; false when the work was deferred (budget, gate, pause). */
  private async runTranslation(item: WorkItem, lane: string): Promise<boolean> {
    const plan = item.plan!
    const cues = this.cues()
    const index = this.cueCache!.index
    const batch = plan.cueIds.map(id => cues[index.get(id)!]).filter(Boolean)
    if (!batch.length) return false
    void lane
    // In-flight marks are memory only: an evicted instance also loses its requests, so the lines become eligible again.
    for (const cue of batch) this.inflight.add(cue.id)
    try {
      return await this.translateBatch(plan, batch, item.kind === 'repair')
    } finally {
      // Always released, also when a gate or budget call throws (for example while the gate restarts
      // during a deploy); otherwise the lines would stay "in flight" for the life of this instance.
      for (const cue of batch) this.inflight.delete(cue.id)
    }
  }

  private async translateBatch(plan: BatchPlan, batch: EngineCue[], repair: boolean): Promise<boolean> {
    const cues = this.cues()
    const index = this.cueCache!.index
    // Lines that have used up their attempts are settled (original text kept) without another model call.
    if (batch.every(cue => this.keepsOriginal(cue, this.failAttempts.get(cue.id) ?? 0))) {
      const settle = primaryProvider(this.env) ?? fallbackProvider(this.env)
      if (settle) {
        this.commitTranslations(batch, new Map(), settle, this.glossary(), repair, 'max_attempts')
        return true
      }
    }
    // A line the primary model keeps failing gets one try on the fallback model.
    const stubborn = (this.failAttempts.get(plan.cueIds[0]) ?? 0) >= 5
    let choice = await this.chooseProvider(plan.priority, stubborn)
    if (!choice) return false
    const chars = batch.reduce((n, c) => n + c.en.length, 0)
    if (choice.fallback) {
      const day = await this.gateStub().reserve(`fallback-chars:${today()}`, chars, budgets(this.env).fallbackCharsPerDay)
      if (!day.ok) {
        // No fallback budget today: a stubborn line goes back to the primary model rather than waiting
        // for tomorrow (its attempts keep counting, so it is settled after LINE_MAX_ATTEMPTS).
        const primary = primaryProvider(this.env)
        if (!stubborn || !primary || this.meta<number>('primaryBrokenUntil', 0) > Date.now()) {
          this.setMeta('retryAt', Date.now() + 10 * 60_000)
          return false
        }
        choice = { provider: primary, fallback: false }
      }
    }
    const { provider } = choice
    const lease = await this.acquire(provider, plan.priority, plan.priority <= 1 ? 8_000 : 45_000)
    if (!lease) {
      if (choice.fallback) await this.gateStub().adjust(`fallback-chars:${today()}`, -chars).catch(() => {})
      return false
    }
    const first = plan.firstIndex
    const last = index.get(batch[batch.length - 1].id)!
    const prompt = buildTranslationPrompt({
      title: this.episode()!.title,
      cues: batch,
      before: cues.slice(Math.max(0, first - 2), first),
      after: cues.slice(last + 1, last + 3),
      glossary: this.glossary(),
    })
    const parser = new BatchParser(prompt.localIds, prompt.sources)
    const received = new Map<string, string>()
    const glossary = this.glossary()
    const accept = (rows: Array<{ id: string; zh: string }>) => {
      for (const row of rows) if (!received.has(row.id)) received.set(row.id, row.zh)
    }
    let outcome: GateOutcome = 'ok'
    let retryAfterMs: number | undefined
    let errorCode = 'missing'
    let rawText = ''
    const started = Date.now()
    try {
      if (!choice.fallback && this.meta<number>('fault:outageUntil', 0) > Date.now()) {
        throw new ProviderError('upstream', 'injected_outage', 503)
      }
      const result = await chatStream(provider, prompt.system, prompt.user, {
        maxTokens: maxTokensFor(chars, batch.length),
        signal: AbortSignal.timeout(plan.priority <= 1 ? 30_000 : 120_000),
        onDelta: delta => { rawText += delta; accept(parser.push(delta)) },
      })
      accept(parser.finish())
      this.recordTokens(provider, result.promptTokens || Math.ceil(prompt.user.length / 3.5), result.completionTokens || received.size * 30, result.costUsd)
      if (!choice.fallback) this.consecutivePrimaryFailures = 0
      const metrics = this.metrics()
      if (!metrics.firstTranslationMs && received.size) metrics.firstTranslationMs = Date.now() - (this.meta<number>('playheadAt', 0) || started)
      metrics.batches = (metrics.batches ?? 0) + 1
      metrics.batchMs = (metrics.batchMs ?? 0) + (Date.now() - started)
      this.flushCounters()
      if (result.finishReason === 'length') {
        const m = this.metrics()
        m.truncated = (m.truncated ?? 0) + 1
        this.flushCounters()
      }
    } catch (error) {
      accept(parser.finish())
      const err = error instanceof ProviderError ? error : new ProviderError('network', 'unknown')
      outcome = err.code === 'rate_limit' ? 'rate_limit' : err.code === 'timeout' ? 'timeout' : err.code === 'aborted' ? 'cancelled' : 'error'
      retryAfterMs = err.retryAfterMs
      errorCode = err.code
      if (!choice.fallback) {
        this.consecutivePrimaryFailures++
        if (err.code === 'auth' || err.code === 'quota' || err.code === 'bad_request') {
          // Persistent provider problem: switch to the fallback for a while, keep retrying primary later.
          this.setMeta('primaryBrokenUntil', Date.now() + 10 * 60_000)
        } else if (err.code !== 'rate_limit' && this.consecutivePrimaryFailures >= 6) {
          // Sustained 5xx/timeouts: use the fallback model briefly, then probe the primary again.
          this.setMeta('primaryBrokenUntil', Date.now() + 3 * 60_000)
          this.consecutivePrimaryFailures = 0
        }
      }
      if (err.code === 'rate_limit') this.setMeta('retryAt', Date.now() + (retryAfterMs ?? 2_000))
      if (choice.fallback && err.code === 'quota') {
        // Workers AI's daily allocation is used up for the account: close today's fallback budget for every episode.
        await this.gateStub().adjust(`fallback-chars:${today()}`, budgets(this.env).fallbackCharsPerDay).catch(() => 0)
      }
      const metrics = this.metrics()
      metrics[`err_${err.code}`] = (metrics[`err_${err.code}`] ?? 0) + 1
      this.flushCounters()
    } finally {
      await this.release(provider, lease, outcome, { ms: Date.now() - started, chars, retryAfterMs })
    }
    if (received.size < batch.length) {
      this.setMeta('lastMiss', { at: Date.now(), model: provider.model, ids: batch.length, got: received.size, error: errorCode, raw: rawText.slice(0, 600), first: batch[0].en.slice(0, 80) })
    }
    this.commitTranslations(batch, received, provider, glossary, repair, errorCode)
    return true
  }

  /** A line the models keep returning nothing for, which is settled by keeping its original text. */
  private keepsOriginal(cue: EngineCue, failed: number): boolean {
    return (failed >= 2 && repeatedSound(cue.en))
      || (failed >= 6 && cue.en.split(/\s+/).length <= 4)
      || failed >= LINE_MAX_ATTEMPTS
  }

  private commitTranslations(batch: EngineCue[], received: Map<string, string>, provider: ProviderSpec, glossary: GlossaryEntry[], repair: boolean, error = 'missing') {
    const done = this.translatedIds()
    const lines = this.translations()
    const rows = batch.map(cue => ({ cue, zh: received.get(cue.id) }))
    const dupes = duplicateFlags(rows.map(r => ({ en: r.cue.en, zh: r.zh ?? '' })))
    const seq = this.currentSeq() + 1
    const now = Date.now()
    const chunk: Array<{ id: string; zh: string; f: string; h: string }> = []
    rows.forEach((row, k) => {
      const failed = this.failAttempts.get(row.cue.id) ?? 0
      let kept = false
      // Lines without words ("34.", "1,200") need no model: digits are the translation.
      if (!row.zh && !/[A-Za-z]/.test(row.cue.en)) row.zh = row.cue.en.replace(/\.$/, '。')
      if (!row.zh && failed >= 2) row.zh = localTranslation(row.cue.en) ?? undefined
      // Lines the models keep returning nothing for keep their original text instead of retrying forever:
      // sound effects ("Doom Doom Doom Boom Boom") after 2 failures, very short lines (names, brands,
      // interjections) after 6, and any line after LINE_MAX_ATTEMPTS, so the episode finishes and costs stay bounded.
      if (!row.zh && this.keepsOriginal(row.cue, failed)) {
        row.zh = row.cue.en
        kept = true
      }
      if (!row.zh) {
        // Only the missing lines are retried, with backoff; nothing becomes permanently failed.
        const fail = this.sql.exec<{ attempts: number }>('SELECT attempts FROM fails WHERE cue_id = ?', row.cue.id).toArray()[0]
        const attempts = (fail?.attempts ?? 0) + 1
        const nextAt = now + LINE_BACKOFF[Math.min(LINE_BACKOFF.length - 1, attempts - 1)]
        this.sql.exec('INSERT INTO fails (cue_id, attempts, next_at, error) VALUES (?, ?, ?, ?) ON CONFLICT(cue_id) DO UPDATE SET attempts = excluded.attempts, next_at = excluded.next_at, error = excluded.error',
          row.cue.id, attempts, nextAt, error)
        this.failAttempts.set(row.cue.id, attempts)
        this.fails().set(row.cue.id, nextAt)
        return
      }
      // A kept original is final: it is not sent to repair.
      const flag = kept ? 'original' : dupes[k] ? 'duplicate' : checkTranslation(row.cue.en, row.zh, glossary)
      const existing = lines.get(row.cue.id)
      // A repair only replaces a flagged line, and only with a clean result.
      if (existing && (existing.flag === 'ok' || (repair && flag !== 'ok'))) {
        if (repair) { this.sql.exec('UPDATE repairs SET done = 1 WHERE cue_id = ?', row.cue.id); this.repairs().delete(row.cue.id) }
        return
      }
      chunk.push({ id: row.cue.id, zh: row.zh, f: flag, h: fnvHash(row.cue.en) })
      lines.set(row.cue.id, { zh: row.zh, flag, seq })
      done.add(row.cue.id)
      if (this.fails().has(row.cue.id)) {
        this.sql.exec('DELETE FROM fails WHERE cue_id = ?', row.cue.id)
        this.fails().delete(row.cue.id)
        this.failAttempts.delete(row.cue.id)
      }
      if (repair) { this.sql.exec('UPDATE repairs SET done = 1 WHERE cue_id = ?', row.cue.id); this.repairs().delete(row.cue.id) }
      else if (flag !== 'ok' && flag !== 'original' && !this.sql.exec('SELECT 1 AS x FROM repairs WHERE cue_id = ?', row.cue.id).toArray().length) {
        this.sql.exec('INSERT INTO repairs (cue_id, flag) VALUES (?, ?)', row.cue.id, flag)
        this.repairs().add(row.cue.id)
      }
    })
    if (chunk.length) {
      this.sql.exec('INSERT INTO trc (seq, items, created_at) VALUES (?, ?, ?)', seq, JSON.stringify(chunk), now)
      // The sequence lives in the trc rows themselves (see currentSeq); no extra stored row per batch.
      this.seqMem = seq
      this.setMeta('model', provider.model)
      this.bump()
    }
  }

  /** Resolves true when a window was sent for recognition; false when it was deferred (budget, gate). */
  private async runAsr(item: WorkItem, lane: string): Promise<boolean> {
    const window = item.window!
    const episode = this.episode()!
    const map = this.meta<AudioMap | null>('mp3', null)
    if (!map || !this.env.AI) return false
    this.asrInflight.add(window.start)
    this.sql.exec("UPDATE asr SET status = 'running', next_at = ? WHERE start = ?", Date.now(), window.start)
    const provider: ProviderSpec = { kind: 'workers-ai', gate: 'whisper', model: 'whisper', ai: this.env.AI }
    const budgetScope = `asr-sec:${today()}`
    const seconds = window.end - window.start + 4 // includes boundary context
    const budget = await this.gateStub().reserve(budgetScope, seconds, budgets(this.env).asrSecondsPerDay)
    if (!budget.ok) {
      this.sql.exec("UPDATE asr SET status = 'retry', next_at = ?, error = 'asr_budget' WHERE start = ?", afterDailyReset(), window.start)
      this.asrInflight.delete(window.start)
      return false
    }
    const lease = await this.acquire(provider, 2, 60_000)
    if (!lease) {
      await this.gateStub().adjust(budgetScope, -seconds)
      this.sql.exec("UPDATE asr SET status = 'retry', next_at = ? WHERE start = ?", Date.now() + 5_000, window.start)
      this.asrInflight.delete(window.start)
      return false
    }
    let outcome: GateOutcome = 'ok'
    const started = Date.now()
    try {
      const result = await recognizeWindow(episode.audioUrl!, map, window, this.env.AI,
        (u, init) => fetchPublicHttpUrl(u, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) }, undefined, 10))
      this.addCost('asrSec', result.audioSec)
      // Each window is persisted as soon as it is recognized.
      await this.acceptTrack({ src: 'asr', provider: 'whisper', cues: result.cues, wholeTrack: false, timed: true, range: window }, episode.durationSec || map.durationSec)
      this.sql.exec("UPDATE asr SET status = 'done', audio_sec = ? WHERE start = ?", result.audioSec, window.start)
      if (map.kind === 'container') {
        const current = this.meta<AudioMap | null>('mp3', null)
        if (current?.kind === 'container' && current.fileSize === map.fileSize && current.etag === map.etag
          && current.url !== result.resolvedUrl) this.setMeta('mp3', { ...current, url: result.resolvedUrl })
      }
      await this.gateStub().adjust(budgetScope, result.audioSec - seconds).catch(() => 0)
    } catch (error) {
      const err = error instanceof AsrError ? error : new AsrError('model_error', true)
      outcome = err.code === 'rate_limit' ? 'rate_limit' : 'error'
      await this.gateStub().adjust(budgetScope, -seconds)
      const row = this.sql.exec<{ attempts: number }>('SELECT attempts FROM asr WHERE start = ?', window.start).toArray()[0]
      const attempts = (row?.attempts ?? 0) + 1
      if (err.code === 'quota') {
        // Workers AI's daily allocation is used up for the whole account: wait for the reset instead of
        // failing, and close today's ASR budget so other episodes stop trying too.
        this.sql.exec("UPDATE asr SET status = 'retry', next_at = ?, error = 'quota' WHERE start = ?", afterDailyReset(), window.start)
        await this.gateStub().adjust(budgetScope, budgets(this.env).asrSecondsPerDay).catch(() => 0)
      } else if (err.code === 'source_changed') {
        // Do not mix timelines if any window from the previous media version was saved.
        if (this.sql.exec("SELECT 1 AS x FROM asr WHERE status = 'done' LIMIT 1").toArray().length) {
          this.sql.exec("UPDATE asr SET status = 'failed', error = 'source_changed' WHERE status != 'done'")
        } else {
          this.sql.exec('DELETE FROM meta WHERE k = ?', 'mp3')
          this.metaMap().delete('mp3')
          this.sql.exec("DELETE FROM asr WHERE status != 'done'")
          this.sql.exec('DELETE FROM jobs WHERE id = ?', 'asr_probe')
        }
      } else if (attempts < (err.retryable ? 10 : 3)) {
        this.sql.exec("UPDATE asr SET status = 'retry', attempts = ?, next_at = ?, error = ? WHERE start = ?",
          attempts, Date.now() + BACKOFF[Math.min(BACKOFF.length - 1, attempts)], err.code, window.start)
      } else {
        this.sql.exec("UPDATE asr SET status = 'failed', attempts = ?, error = ? WHERE start = ?", attempts, err.code, window.start)
      }
    } finally {
      this.asrInflight.delete(window.start)
      await this.release(provider, lease, outcome, { ms: Date.now() - started })
      void lane
    }
    if (episode.kind === 'podcast') this.derivePodcastStatus()
    return true
  }

  /* -------------------------------------------------- persistence outputs */

  private async maybeArtifacts() {
    const progress = this.progress()
    const rev = this.meta<string | null>('rev', null)
    if (!rev || progress.translation !== 'complete' || this.meta('artifactRev', null) === rev) return
    const episode = this.episode()!
    const lines = this.translations()
    const zh = new Map([...lines].map(([id, t]) => [id, t.zh]))
    const body = JSON.stringify({
      episodeId: episode.id, title: episode.title, rev, promptVersion: PROMPT_VERSION,
      cues: this.cues().map(c => ({ ...c, zh: zh.get(c.id) ?? '' })),
    })
    await this.env.STORE.put(`engine/v1/${episode.id}/bilingual/${rev}.json`, body, { httpMetadata: { contentType: 'application/json' } })
    this.setMeta('artifactRev', rev)
  }

  private async ledger(kind: string, provider: string, amount: number, unit: string) {
    const episode = this.episode()
    if (!episode) return
    await this.env.DB.prepare('INSERT INTO cost_ledger (episode_id, kind, provider, amount, unit, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(episode.id, kind, provider, amount, unit, Date.now()).run()
  }

  /** Outbox: the D1 index trails the DO state by version and is retried until it matches. */
  private async syncIndex() {
    const version = this.meta<number>('version', 0)
    if (version === this.meta<number>('indexedVersion', -1)) return
    const episode = this.episode()
    if (!episode) return
    const progress = this.progress()
    const costs = this.costs()
    const coverage = this.coverage()
    const metrics = this.metrics()
    await this.env.DB.prepare(`INSERT INTO episodes (id, kind, title, duration_sec, caption_status, caption_detail, translation_status,
        translated, total, coverage_ratio, rev, source, cancelled, apify_usd, ai_usd, ai_in, ai_out, ai_requests, asr_sec,
        first_captions_at, translation_done_at, created_at, updated_at, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, duration_sec = excluded.duration_sec, caption_status = excluded.caption_status,
        caption_detail = excluded.caption_detail, translation_status = excluded.translation_status, translated = excluded.translated,
        total = excluded.total, coverage_ratio = excluded.coverage_ratio, rev = excluded.rev, source = excluded.source,
        cancelled = excluded.cancelled, apify_usd = excluded.apify_usd, ai_usd = excluded.ai_usd, ai_in = excluded.ai_in,
        ai_out = excluded.ai_out, ai_requests = excluded.ai_requests, asr_sec = excluded.asr_sec,
        first_captions_at = excluded.first_captions_at, translation_done_at = excluded.translation_done_at,
        updated_at = excluded.updated_at, heartbeat_at = excluded.heartbeat_at`)
      .bind(episode.id, episode.kind, episode.title, episode.durationSec, progress.captions, progress.captionDetail ?? null,
        progress.translation, progress.translated, progress.total, coverage?.ratio ?? 0, this.meta('rev', null),
        this.currentRevision()?.source ?? null, this.meta('cancelled', false) ? 1 : 0, costs.apifyUsd ?? 0, costs.aiUsd ?? 0,
        (costs['ling:in'] ?? 0) + (costs['workers-ai:in'] ?? 0), (costs['ling:out'] ?? 0) + (costs['workers-ai:out'] ?? 0),
        (costs['ling:requests'] ?? 0) + (costs['workers-ai:requests'] ?? 0), costs.asrSec ?? 0,
        metrics.firstCaptionsAt ?? null, metrics.translationDoneAt ?? null, episode.createdAt, this.updatedAt() || Date.now(), Date.now())
      .run()
    this.setMeta('indexedVersion', version)
    this.setMeta('updatedAt', this.updatedAt())
  }
}
