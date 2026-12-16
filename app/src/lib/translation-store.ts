/**
 * Sentence-level SubtitleTranslationStore:
 * - L1: In-memory Map<episodeId, Map<sentenceId, SubtitleTranslationRecord>> for instant (<1ms) player reads.
 * - L2: IndexedDB (`db.subtitleTranslations`) per-sentence atomic persistence — never rewrites whole Episode blobs.
 * - Consistency:
 *   * Prevents older writes from overwriting newer translations.
 *   * Prevents empty/incomplete translations from overwriting valid ones.
 *   * Preserves matching translations across caption refreshes via `sourceTextHash`.
 *   * Tombstones deleted episodes so stale background tasks can never resurrect them.
 *   * Reuses valid cached translations across model/prompt upgrades unless explicitly forced.
 */
import { db } from './db'
import type { SubtitleTranslationRecord } from './db'
import type { Sentence } from './types'

export const DEFAULT_TARGET_LANG = 'zh-CN'

export interface SentenceTranslationWrite {
  sentenceId: number
  en: string
  translation: string
  provider: string
  model: string
  promptVersion: string
  sourceRevision?: string
  updatedAt?: number
}

type EpisodeListener = (episodeId: string, updated: Map<number, string>) => void

const l1ByEpisode = new Map<string, Map<number, SubtitleTranslationRecord>>()
const deletedEpisodes = new Set<string>()
const listeners = new Set<EpisodeListener>()

const MAX_L1_EPISODES = 24

/** Fast synchronous deterministic 64-bit hex hash (dual FNV-1a) for source sentence matching. */
export function hashSourceText(text: string): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code + ((i + 1) * 31)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function computeSourceRevision(sentences: ReadonlyArray<Pick<Sentence, 'i' | 'en'>>): string {
  if (!sentences.length) return 'empty'
  const sample = sentences.length <= 24
    ? sentences.map(s => `${s.i}:${s.en.trim()}`).join('\n')
    : [
      ...sentences.slice(0, 8),
      ...sentences.slice(Math.floor(sentences.length / 2) - 4, Math.floor(sentences.length / 2) + 4),
      ...sentences.slice(-8),
    ].map(s => `${s.i}:${s.en.trim()}`).join('\n')
  return `rev_${sentences.length}_${hashSourceText(sample)}`
}

export function isValidTranslationText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && /\p{Script=Han}/u.test(value)
}

function getOrCreateL1(episodeId: string): Map<number, SubtitleTranslationRecord> {
  let map = l1ByEpisode.get(episodeId)
  if (map) {
    // LRU touch
    l1ByEpisode.delete(episodeId)
    l1ByEpisode.set(episodeId, map)
    return map
  }
  map = new Map()
  l1ByEpisode.set(episodeId, map)
  while (l1ByEpisode.size > MAX_L1_EPISODES) {
    const oldest = l1ByEpisode.keys().next().value
    if (oldest !== undefined) l1ByEpisode.delete(oldest)
  }
  return map
}

function emitEpisodeUpdate(episodeId: string, changed: Map<number, string>) {
  if (!changed.size) return
  for (const listener of listeners) {
    try {
      listener(episodeId, changed)
    } catch {
      // Listener errors never break persistence
    }
  }
}

export function subscribeTranslationStore(listener: EpisodeListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Synchronous L1 read for instant rendering without awaiting IndexedDB. */
export function getCachedTranslationsSync(
  episodeId: string,
  sentences: ReadonlyArray<Pick<Sentence, 'i' | 'en' | 'zh'>>,
): Map<number, string> {
  const result = new Map<number, string>()
  const l1 = l1ByEpisode.get(episodeId)
  for (const sentence of sentences) {
    const rec = l1?.get(sentence.i)
    if (rec && rec.sourceTextHash === hashSourceText(sentence.en) && isValidTranslationText(rec.translation)) {
      result.set(sentence.i, rec.translation)
    } else if (isValidTranslationText(sentence.zh)) {
      result.set(sentence.i, sentence.zh.trim())
    }
  }
  return result
}

/**
 * Hydrate L1 from L2 (IndexedDB) for an episode, matching by `sentenceId` + `sourceTextHash`
 * and falling back to text-hash match if captions shifted indices after refresh.
 */
export async function hydrateEpisodeTranslations(
  episodeId: string,
  sentences: ReadonlyArray<Pick<Sentence, 'i' | 'en' | 'zh'>>,
  targetLanguage = DEFAULT_TARGET_LANG,
): Promise<{ translations: Map<number, string>; cacheHits: number }> {
  deletedEpisodes.delete(episodeId)
  const l1 = getOrCreateL1(episodeId)
  const translations = new Map<number, string>()
  let cacheHits = 0

  let rows: SubtitleTranslationRecord[] = []
  if (typeof indexedDB !== 'undefined') {
    try {
      rows = await db.subtitleTranslations
        .where('[episodeId+targetLanguage]')
        .equals([episodeId, targetLanguage])
        .toArray()
    } catch {
      rows = []
    }
  }

  const byId = new Map<number, SubtitleTranslationRecord>()
  const byHash = new Map<string, SubtitleTranslationRecord>()
  for (const row of rows) {
    if (!isValidTranslationText(row.translation)) continue
    byId.set(row.sentenceId, row)
    const prevHash = byHash.get(row.sourceTextHash)
    if (!prevHash || row.updatedAt >= prevHash.updatedAt) {
      byHash.set(row.sourceTextHash, row)
    }
    const existingL1 = l1.get(row.sentenceId)
    if (!existingL1 || row.updatedAt >= existingL1.updatedAt) {
      l1.set(row.sentenceId, row)
    }
  }

  for (const sentence of sentences) {
    const expectedHash = hashSourceText(sentence.en)
    const direct = l1.get(sentence.i) ?? byId.get(sentence.i)
    if (direct && direct.sourceTextHash === expectedHash && isValidTranslationText(direct.translation)) {
      translations.set(sentence.i, direct.translation.trim())
      cacheHits++
      continue
    }
    const matchedByText = byHash.get(expectedHash)
    if (matchedByText && isValidTranslationText(matchedByText.translation)) {
      translations.set(sentence.i, matchedByText.translation.trim())
      cacheHits++
      continue
    }
    if (isValidTranslationText(sentence.zh)) {
      translations.set(sentence.i, sentence.zh.trim())
      cacheHits++
    }
  }

  return { translations, cacheHits }
}

/**
 * Atomically persist one or more completed sentence translations to L1 + L2 (`db.subtitleTranslations`).
 * Guarantees:
 * - Never resurrects a deleted episode.
 * - Never overwrites a newer valid translation with an older or invalid one.
 * - Does not rewrite `db.customEpisodes` (avoiding copying `localAudioBlob` or concurrent clobbering).
 */
export async function saveSentenceTranslations(
  episodeId: string,
  items: SentenceTranslationWrite[],
  options: {
    targetLanguage?: string
    forceOverwrite?: boolean
    checkEpisodeExists?: boolean
  } = {},
): Promise<Map<number, string>> {
  const saved = new Map<number, string>()
  if (!items.length || deletedEpisodes.has(episodeId)) return saved

  const targetLanguage = options.targetLanguage ?? DEFAULT_TARGET_LANG
  const now = Date.now()
  const l1 = getOrCreateL1(episodeId)
  const recordsToWrite: SubtitleTranslationRecord[] = []

  for (const item of items) {
    if (!Number.isInteger(item.sentenceId) || item.sentenceId < 0) continue
    if (!isValidTranslationText(item.translation)) continue
    const cleanZh = item.translation.trim()
    const sourceTextHash = hashSourceText(item.en)
    const updatedAt = item.updatedAt ?? now
    const existingL1 = l1.get(item.sentenceId)
    if (
      !options.forceOverwrite
      && existingL1
      && existingL1.sourceTextHash === sourceTextHash
      && isValidTranslationText(existingL1.translation)
      && existingL1.updatedAt > updatedAt
    ) {
      continue
    }
    const record: SubtitleTranslationRecord = {
      episodeId,
      sentenceId: item.sentenceId,
      sourceTextHash,
      sourceRevision: item.sourceRevision ?? '',
      targetLanguage,
      translation: cleanZh,
      provider: item.provider,
      model: item.model,
      promptVersion: item.promptVersion,
      updatedAt,
    }
    l1.set(item.sentenceId, record)
    saved.set(item.sentenceId, cleanZh)
    recordsToWrite.push(record)
  }

  if (!recordsToWrite.length) return saved

  // Notify UI subscribers immediately from L1 before IndexedDB commit finishes
  emitEpisodeUpdate(episodeId, saved)

  if (typeof indexedDB !== 'undefined') {
    try {
      await db.transaction('rw', [db.customEpisodes, db.subtitleTranslations], async () => {
        if (deletedEpisodes.has(episodeId)) return
        if (options.checkEpisodeExists !== false) {
          const ep = await db.customEpisodes.get(episodeId)
          if (!ep) return
        }
        const keys: [string, number, string][] = recordsToWrite.map(r => [r.episodeId, r.sentenceId, r.targetLanguage])
        const existingRows = await db.subtitleTranslations.bulkGet(keys)
        const finalPut: SubtitleTranslationRecord[] = []
        for (let idx = 0; idx < recordsToWrite.length; idx++) {
          const next = recordsToWrite[idx]
          const prev = existingRows[idx]
          if (
            !options.forceOverwrite
            && prev
            && prev.sourceTextHash === next.sourceTextHash
            && isValidTranslationText(prev.translation)
            && prev.updatedAt > next.updatedAt
          ) {
            continue
          }
          finalPut.push(next)
        }
        if (finalPut.length) {
          await db.subtitleTranslations.bulkPut(finalPut)
        }
      })
    } catch {
      // L1 still holds the translation for this session; persistence errors never break playback
    }
  }

  return saved
}

/** Delete all sentence-level cached translations for an episode and tombstone it against stale writes. */
export async function deleteEpisodeTranslations(episodeId: string): Promise<void> {
  deletedEpisodes.add(episodeId)
  l1ByEpisode.delete(episodeId)
  if (typeof indexedDB !== 'undefined') {
    try {
      await db.subtitleTranslations.where('episodeId').equals(episodeId).delete()
    } catch {
      // ignore
    }
  }
}

/** Clear tombstone when an episode with the same slug (e.g. re-imported YouTube video) is explicitly created again. */
export function unmarkEpisodeDeleted(episodeId: string): void {
  deletedEpisodes.delete(episodeId)
}

export function isEpisodeTombstoned(episodeId: string): boolean {
  return deletedEpisodes.has(episodeId)
}

/** Testing helper to reset in-memory L1 state cleanly. */
export function resetTranslationStoreForTests(): void {
  l1ByEpisode.clear()
  deletedEpisodes.clear()
  listeners.clear()
}
