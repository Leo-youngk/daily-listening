/**
 * Client side of the background content engine.
 *
 * The engine (Cloudflare Worker + Durable Objects) fetches captions, fills gaps and
 * translates whole episodes on its own. The app only:
 *   1. registers an episode right after import,
 *   2. reports the playback position (priority hint, never a stop signal),
 *   3. pulls incremental results (caption revision + translation cursor) into
 *      IndexedDB so everything keeps working offline.
 * Closing the app, locking the phone or switching episodes never stops cloud work.
 */
import type { CreateEpisodeRequest, EngineCue, EngineProgress, EngineState } from '../../shared/engine-protocol'
import { ENGINE_DEVICE_HEADER, podcastEpisodeId, youtubeEpisodeId } from '../../shared/engine-protocol'
import { db, notifyCustomEpisodes } from './db'
import type { CustomEpisodeRecord } from './db'
import {
  computeSourceRevision, hashSourceText, isEpisodeTombstoned, isValidTranslationText, saveSentenceTranslations,
} from './translation-store'
import type { Sentence } from './types'

const DEVICE_KEY = 'dtl.engine.device'
const BASE = '/api/engine/v1'

type EngineStateWire = EngineState & { cueDelta?: { added: EngineCue[]; removed: string[] }; more?: boolean }

export function engineDeviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_KEY)
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      id = `d${crypto.randomUUID().replace(/-/g, '')}`
      localStorage.setItem(DEVICE_KEY, id)
    }
    return id
  } catch {
    return 'd-anonymous-device'
  }
}

function headers(): HeadersInit {
  return { 'Content-Type': 'application/json', [ENGINE_DEVICE_HEADER]: engineDeviceId() }
}

/** Episodes the engine can process on its own (a local audio file stays on the device). */
export function engineRequestFor(record: CustomEpisodeRecord, position?: number): CreateEpisodeRequest | null {
  if (record.localAudioBlob) return null
  const base = { title: record.title, author: record.speaker, durationSec: record.duration || undefined, position }
  if (record.youtubeId) return { kind: 'youtube', videoId: record.youtubeId, ...base }
  if (record.audioUrl && /^https?:\/\//i.test(record.audioUrl)) {
    return {
      kind: 'podcast', audioUrl: record.audioUrl, ...base,
      feedUrl: record.feedUrl && record.feedUrl !== record.audioUrl ? record.feedUrl : undefined,
      transcriptUrl: record.transcriptUrl,
    }
  }
  return null
}

export function engineIdFor(record: CustomEpisodeRecord): string | null {
  if (record.localAudioBlob) return null
  if (record.youtubeId) return youtubeEpisodeId(record.youtubeId)
  if (record.audioUrl) return podcastEpisodeId(record.audioUrl)
  return null
}

function captionSourceOf(source: string | null): CustomEpisodeRecord['captionSource'] {
  if (!source) return undefined
  if (source.includes('whisper')) return 'asr'
  if (source === 'rss') return 'rss'
  if (source === 'lexfridman' || source === 'description-file') return 'publisher'
  return 'track'
}

/**
 * Apply an engine state to IndexedDB. Captions are rewritten only when the
 * revision changes; translations are per-sentence writes keyed by source hash,
 * so a new revision keeps every translation whose English is unchanged.
 */
export async function applyEngineState(slug: string, state: EngineStateWire): Promise<{ captionsChanged: boolean; translated: number }> {
  if (isEpisodeTombstoned(slug)) return { captionsChanged: false, translated: 0 }
  const record = await db.customEpisodes.get(slug)
  if (!record) return { captionsChanged: false, translated: 0 }
  let sentences = record.sentences as Sentence[]
  let captionsChanged = false
  let cues: EngineCue[] | null = null
  if (state.cues) cues = state.cues
  else if (state.cueDelta && sentences.every(s => s.cid)) {
    const removed = new Set(state.cueDelta.removed)
    const kept: EngineCue[] = sentences.filter(s => !removed.has(s.cid!))
      .map(s => ({ id: s.cid!, start: s.start, end: s.end, en: s.en, src: 'yt-manual' as const }))
    cues = [...kept, ...state.cueDelta.added].sort((a, b) => a.start - b.start)
  }
  // Rewrite on a new revision, or when local cues no longer match the engine's (older app data).
  const mismatch = !sentences.length || sentences.some(s => !s.cid) || (cues !== null && cues.length !== sentences.length)
  if (cues && state.revision && (state.revision !== record.engineRev || mismatch)) {
    const zhByHash = new Map<string, string>()
    for (const s of sentences) if (isValidTranslationText(s.zh)) zhByHash.set(hashSourceText(s.en), s.zh)
    sentences = cues.map((cue, i) => ({
      i, start: cue.start, end: cue.end, en: cue.en, zh: zhByHash.get(hashSourceText(cue.en)) ?? '', cid: cue.id,
    }))
    captionsChanged = true
  }
  const byCid = new Map(sentences.map(s => [s.cid, s]))
  const writes = []
  for (const t of state.translations) {
    const sentence = byCid.get(t.id)
    if (!sentence || !isValidTranslationText(t.zh) && !t.zh) continue
    writes.push({ sentenceId: sentence.i, en: sentence.en, translation: t.zh, provider: 'engine', model: 'engine', promptVersion: 'engine-zh-v1' })
  }
  const partial = Boolean(state.coverage?.missing.length)
  await db.transaction('rw', db.customEpisodes, async () => {
    const latest = await db.customEpisodes.get(slug)
    if (!latest || isEpisodeTombstoned(slug)) return
    const patch: Partial<CustomEpisodeRecord> = {
      engineId: state.episodeId,
      engineSeq: Math.max(latest.engineSeq ?? 0, state.seq),
      engineProgress: state.progress,
    }
    if (captionsChanged) {
      Object.assign(patch, {
        sentences,
        engineRev: state.revision ?? undefined,
        sourceRevision: computeSourceRevision(sentences),
        transcriptPartial: partial || undefined,
        timestampsUnaligned: state.timed === false || undefined,
        captionSource: captionSourceOf(state.source),
        duration: latest.duration > 0 ? latest.duration : Math.round(state.durationSec || 0),
        updatedAt: Date.now(),
      })
    } else if (latest.transcriptPartial !== (partial || undefined) && latest.engineRev === state.revision) {
      patch.transcriptPartial = partial || undefined
    }
    await db.customEpisodes.update(slug, patch)
  })
  if (writes.length) {
    // Letter-free lines ("34.") have no Han text but are valid; the store only accepts Han.
    await saveSentenceTranslations(slug, writes.filter(w => isValidTranslationText(w.translation)))
  }
  if (captionsChanged) notifyCustomEpisodes()
  return { captionsChanged, translated: writes.length }
}

async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { ...headers(), ...(init.headers ?? {}) },
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string; error?: string }
    throw Object.assign(new Error(body.error || `engine_http_${response.status}`), { status: response.status, code: body.code })
  }
  return await response.json() as T
}

const registering = new Map<string, Promise<boolean>>()

/** Register (idempotent) and pull the first results. Resolves false if the engine is unreachable. */
export function registerWithEngine(slug: string, position?: number): Promise<boolean> {
  const pending = registering.get(slug)
  if (pending) return pending
  const job = (async () => {
    // Never rejects: a local storage error must hand the episode back to the in-app flow, like a network error.
    try {
      const record = await db.customEpisodes.get(slug)
      if (!record) return false
      const body = engineRequestFor(record, position)
      if (!body) return false
      const state = await request<EngineStateWire>('/episodes', { method: 'POST', body: JSON.stringify(body) })
      await applyEngineState(slug, state)
      return true
    } catch {
      return false
    }
  })().finally(() => registering.delete(slug))
  registering.set(slug, job)
  return job
}

export function forgetEngineEpisode(record: CustomEpisodeRecord) {
  const id = record.engineId ?? engineIdFor(record)
  if (!id) return
  void fetch(`${BASE}/episodes/${encodeURIComponent(id)}/interest`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ active: false }), keepalive: true,
  }).catch(() => {})
}

/** Local cues carry engine ids: deltas are safe. Otherwise pull everything again. */
function healthy(record: CustomEpisodeRecord): boolean {
  return Boolean(record.engineRev && record.sentences.length && record.sentences.every(s => s.cid))
}

function syncQuery(record: CustomEpisodeRecord): URLSearchParams {
  const qs = new URLSearchParams()
  if (healthy(record)) {
    if (record.engineSeq) qs.set('since', String(record.engineSeq))
    qs.set('rev', record.engineRev!)
  }
  return qs
}

type Listener = (progress: EngineProgress | null, revision: string | null) => void

interface Watch {
  slug: string
  listeners: Set<Listener>
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
  progress: EngineProgress | null
  revision: string | null
  lastPlayhead: number
  lastPlayheadAt: number
  failures: number
}

function finished(progress: EngineProgress | null): boolean {
  if (!progress) return false
  const captionsDone = ['complete', 'no_captions', 'unaligned', 'failed'].includes(progress.captions)
    || (progress.captions === 'unavailable' && !progress.total)
  return captionsDone && (progress.translation === 'complete' || !progress.total)
}

/** Polls watched episodes while the app is visible; the engine keeps working regardless. */
class EngineSync {
  private readonly watches = new Map<string, Watch>()

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) for (const w of this.watches.values()) this.schedule(w, 0)
      })
    }
  }

  watch(slug: string, listener: Listener): () => void {
    let w = this.watches.get(slug)
    if (!w) {
      w = { slug, listeners: new Set(), timer: null, inFlight: false, progress: null, revision: null, lastPlayhead: -1, lastPlayheadAt: 0, failures: 0 }
      this.watches.set(slug, w)
    }
    w.listeners.add(listener)
    if (w.progress) listener(w.progress, w.revision)
    this.schedule(w, 0)
    return () => {
      w!.listeners.delete(listener)
      if (!w!.listeners.size) {
        if (w!.timer) clearTimeout(w!.timer)
        this.watches.delete(slug)
      }
    }
  }

  private schedule(w: Watch, delay: number) {
    if (w.timer) clearTimeout(w.timer)
    w.timer = setTimeout(() => { void this.tick(w) }, delay)
  }

  private emit(w: Watch, progress: EngineProgress | null, revision: string | null) {
    w.progress = progress
    w.revision = revision
    for (const listener of w.listeners) listener(progress, revision)
  }

  private async tick(w: Watch) {
    w.timer = null
    if (w.inFlight || !this.watches.has(w.slug)) return
    if (typeof document !== 'undefined' && document.hidden) return
    const record = await db.customEpisodes.get(w.slug)
    if (!record?.engineId) return
    w.inFlight = true
    try {
      const state = await request<EngineStateWire>(`/episodes/${encodeURIComponent(record.engineId)}/state?${syncQuery(record)}`)
      await applyEngineState(w.slug, state)
      w.failures = 0
      this.emit(w, state.progress, state.revision)
      if (state.more) return this.schedule(w, 200)
      if (finished(state.progress)) return
      const busy = state.progress.translation === 'running' || ['discovering', 'asr_processing', 'partial'].includes(state.progress.captions)
      this.schedule(w, busy ? 1_500 : 6_000)
    } catch (error) {
      w.failures++
      // 404: the engine lost or never had this episode — register it again.
      if ((error as { status?: number }).status === 404) void registerWithEngine(w.slug)
      this.schedule(w, Math.min(30_000, 2_000 * 2 ** Math.min(4, w.failures)))
    } finally {
      w.inFlight = false
    }
  }

  /** Priority hint; large jumps are sent immediately, steady playback every 20 s. */
  reportPlayhead(slug: string, time: number) {
    const w = this.watches.get(slug)
    if (!w || !Number.isFinite(time)) return
    const now = Date.now()
    const jumped = Math.abs(time - w.lastPlayhead) > 12
    if (!jumped && now - w.lastPlayheadAt < 20_000) return
    if (finished(w.progress) && w.progress?.translation === 'complete') return
    w.lastPlayhead = time
    w.lastPlayheadAt = now
    void (async () => {
      const record = await db.customEpisodes.get(slug)
      if (!record?.engineId) return
      try {
        const state = await request<EngineStateWire>(`/episodes/${encodeURIComponent(record.engineId)}/playhead`, {
          method: 'POST',
          body: JSON.stringify({ t: time, ...(healthy(record) ? { since: record.engineSeq ?? 0, rev: record.engineRev } : { since: 0 }) }),
        }, 25_000)
        await applyEngineState(slug, state)
        this.emit(w, state.progress, state.revision)
      } catch { /* the regular poll catches up */ }
    })()
  }
}

export const engineSync = new EngineSync()

/** After app start: pull finished work for recently imported episodes so they open bilingual. */
export async function catchUpEngineEpisodes(limit = 6): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  const recent = await db.customEpisodes.orderBy('addedAt').reverse().limit(30).toArray()
  const pending = recent.filter(r => r.engineId && !finished(r.engineProgress ?? null)).slice(0, limit)
  for (const record of pending) {
    try {
      const state = await request<EngineStateWire>(`/episodes/${encodeURIComponent(record.engineId!)}/state?${syncQuery(record)}`)
      await applyEngineState(record.slug, state)
    } catch { /* offline or engine unavailable: try next start */ }
  }
}

export function engineStatusText(progress: EngineProgress | null, timed = true): string | null {
  if (!progress) return '正在连接后台处理'
  const pct = progress.total ? Math.floor(progress.translated / progress.total * 100) : 0
  switch (progress.captions) {
    case 'discovering':
    case 'retrying':
      return progress.total ? `正在获取原字幕 · 中文 ${pct}%` : '正在获取原字幕'
    case 'rate_limited':
      return progress.captionDetail === 'asr_quota' ? '今天的语音识别额度已用完，明天自动继续' : '暂时受限，自动恢复中'
    case 'asr_processing':
    case 'partial':
      return `正在补全字幕${progress.captionDetail && /%$/.test(progress.captionDetail) ? ` · 英文 ${progress.captionDetail}` : ''}${progress.total ? ` · 中文 ${pct}%` : ''}`
    case 'no_captions':
      return '这期视频没有英文字幕'
    case 'unavailable':
      return progress.captionDetail === 'video_unavailable' ? '视频不可用' : '暂时无法获取字幕，稍后自动重试'
    case 'failed':
      return '字幕获取失败，稍后自动重试'
    default:
      break
  }
  if (progress.translation === 'rate_limited') return `暂时受限，自动恢复中 · ${pct}%`
  if (progress.translation === 'paused') return '翻译额度已用完，额度恢复后自动继续'
  if (progress.translation === 'complete') return timed ? null : '当前文稿暂无精确时间轴'
  return `正在翻译 · ${pct}%`
}
