import { db, notifyBooks, notifyCards, notifyCustomEpisodes, notifyNotes } from './db'
import type {
  BookChapterRecord,
  BookRecord,
  CardContext,
  CardRecord,
  CustomEpisodeRecord,
  ReviewRecord,
  Playlist,
  SentenceNoteRecord,
  SubtitleTranslationRecord,
} from './db'
import { validatePlaylists } from './playlists'
import { loadFavorites, loadProgress, loadStats } from './storage'
import type { ProgressMap } from './types'

const LOCAL_KEYS = ['dtl.progress', 'dtl.favorites', 'dtl.stats', 'dtl.settings'] as const
const FORMAT = 'daily-listening-backup'
const MAX_BACKUP_TEXT_BYTES = 128 * 1024 * 1024

type BackupEpisode = Omit<CustomEpisodeRecord, 'localAudioBlob'> & { localAudio?: string }

interface LegacyBackup {
  format: typeof FORMAT
  version: 1 | 2
  exportedAt: string
  cards: CardRecord[]
  reviews: ReviewRecord[]
  local: Record<string, string>
}

interface BackupFile extends LegacyBackup {
  version: 2
  books: BookRecord[]
  bookChapters: BookChapterRecord[]
  notes: SentenceNoteRecord[]
  episodes: BackupEpisode[]
  playlists?: Playlist[]
  subtitleTranslations?: SubtitleTranslationRecord[]
}

async function encodeAudio(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  // Process in multiples of 3 bytes (48 KiB) so each chunk encodes cleanly without padding mid-stream.
  const chunkSize = 48 * 1024
  const parts: string[] = [`data:${blob.type || 'application/octet-stream'};base64,`]
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
    let binary = ''
    for (let i = 0; i < slice.length; i += 0x4000) {
      binary += String.fromCharCode(...slice.subarray(i, Math.min(slice.length, i + 0x4000)))
    }
    parts.push(btoa(binary))
  }
  return parts.join('')
}

/** Decode base64 in 64 KiB character chunks to reduce peak memory spikes on iOS Safari. */
function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '')
  const outChunks: Uint8Array[] = []
  let totalBytes = 0
  // 65536 chars = exact multiple of 4 base64 chars -> 49152 bytes per chunk
  const charChunk = 65_536
  for (let offset = 0; offset < clean.length; offset += charChunk) {
    const decoded = atob(clean.slice(offset, offset + charChunk))
    const buf = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) buf[i] = decoded.charCodeAt(i)
    outChunks.push(buf)
    totalBytes += buf.byteLength
  }
  const combined = new Uint8Array(totalBytes)
  let pos = 0
  for (const chunk of outChunks) {
    combined.set(chunk, pos)
    pos += chunk.byteLength
  }
  return combined
}

function decodeEpisode({ localAudio, ...episode }: BackupEpisode): CustomEpisodeRecord {
  if (localAudio === undefined) return episode
  const match = /^data:([^,]*);base64,([A-Za-z0-9+/=\s]*)$/.exec(localAudio)
  if (!match) throw new Error('备份中的本地音频已损坏')
  const bytes = decodeBase64ToBytes(match[2])
  return { ...episode, localAudioBlob: new Blob([bytes.buffer as ArrayBuffer], { type: match[1] }) }
}

function cardRecencyScore(card: CardRecord): number {
  return Math.max(
    Number.isFinite(card.updatedAt) ? card.updatedAt : 0,
    Number.isFinite(card.last_review) ? (card.last_review ?? 0) : 0,
    Number.isFinite(card.addedAt) ? card.addedAt : 0,
  )
}

function mergeCardContexts(primary: CardContext[] = [], secondary: CardContext[] = []): CardContext[] {
  const seen = new Set<string>()
  const out: CardContext[] = []
  for (const ctx of [...primary, ...secondary]) {
    if (!ctx || typeof ctx.slug !== 'string') continue
    const key = `${ctx.slug}:${ctx.i}:${ctx.start}:${ctx.en}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ctx)
  }
  return out
}

function isIncomingCardNewer(incoming: CardRecord, existing: CardRecord): boolean {
  const incomingScore = cardRecencyScore(incoming)
  const existingScore = cardRecencyScore(existing)
  if (incomingScore !== existingScore) return incomingScore > existingScore
  const incomingReps = Number.isFinite(incoming.reps) ? incoming.reps : 0
  const existingReps = Number.isFinite(existing.reps) ? existing.reps : 0
  return incomingReps > existingReps
}

function mergeCardsNonClobbering(existing: CardRecord | undefined, incoming: CardRecord): { card: CardRecord; changed: boolean } {
  if (!existing) {
    return {
      card: { ...incoming, contexts: mergeCardContexts(incoming.contexts) },
      changed: true,
    }
  }
  if (isIncomingCardNewer(incoming, existing)) {
    return {
      card: {
        ...incoming,
        meaning: incoming.meaning || existing.meaning,
        phonetic: incoming.phonetic || existing.phonetic,
        contexts: mergeCardContexts(incoming.contexts, existing.contexts),
      },
      changed: true,
    }
  }
  // Keep newer local FSRS state intact; only union-merge missing contexts or dictionary metadata.
  const mergedContexts = mergeCardContexts(existing.contexts, incoming.contexts)
  const meaning = existing.meaning || incoming.meaning
  const phonetic = existing.phonetic || incoming.phonetic
  const metadataChanged = mergedContexts.length !== (existing.contexts?.length ?? 0)
    || meaning !== existing.meaning
    || phonetic !== existing.phonetic
  return {
    card: metadataChanged ? { ...existing, meaning, phonetic, contexts: mergedContexts } : existing,
    changed: metadataChanged,
  }
}

const tables = [
  db.cards,
  db.reviews,
  db.books,
  db.bookChapters,
  db.notes,
  db.customEpisodes,
  db.subtitleTranslations,
  db.playlists,
]

export async function exportBackup(): Promise<Blob> {
  const [cards, reviews, books, bookChapters, notes, customEpisodes, subtitleTranslations, playlists] = await db.transaction('r', tables, () =>
    Promise.all([
      db.cards.toArray(),
      db.reviews.toArray(),
      db.books.toArray(),
      db.bookChapters.toArray(),
      db.notes.toArray(),
      db.customEpisodes.toArray(),
      db.subtitleTranslations.toArray(),
      db.playlists.toArray(),
    ]),
  )
  const local: Record<string, string> = {}
  for (const key of LOCAL_KEYS) {
    const value = localStorage.getItem(key)
    if (value !== null) local[key] = value
  }
  const episodes: BackupEpisode[] = []
  for (const { localAudioBlob, ...episode } of customEpisodes) {
    episodes.push({ ...episode, localAudio: localAudioBlob ? await encodeAudio(localAudioBlob) : undefined })
  }
  const file: BackupFile = {
    format: FORMAT,
    version: 2,
    exportedAt: new Date().toISOString(),
    cards,
    reviews,
    local,
    books,
    bookChapters,
    notes,
    episodes,
    playlists,
    subtitleTranslations,
  }
  return new Blob([JSON.stringify(file)], { type: 'application/json' })
}

function readLocalBackup(local: LegacyBackup['local'] = {}) {
  const merged = new Map<string, string>()
  for (const key of LOCAL_KEYS) {
    if (local[key] === undefined) continue
    const value = JSON.parse(local[key])
    switch (key) {
      case 'dtl.progress': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('备份中的收听进度无效')
        const progress = { ...loadProgress() }
        for (const [slug, entry] of Object.entries(value as ProgressMap)) {
          if (!entry || !Number.isFinite(entry.updatedAt) || !Number.isFinite(entry.pos) || !Number.isFinite(entry.duration)) {
            throw new Error('备份中的收听进度无效')
          }
          if (!progress[slug] || entry.updatedAt >= progress[slug].updatedAt) progress[slug] = entry
        }
        merged.set(key, JSON.stringify(progress))
        break
      }
      case 'dtl.favorites':
        if (!Array.isArray(value) || value.some(slug => typeof slug !== 'string')) throw new Error('备份中的收藏无效')
        merged.set(key, JSON.stringify([...new Set([...loadFavorites(), ...value])]))
        break
      case 'dtl.stats': {
        if (!Array.isArray(value?.days) || value.days.some((day: unknown) => typeof day !== 'string')
          || !Number.isFinite(value.seconds)) throw new Error('备份中的打卡记录无效')
        const previous = loadStats()
        merged.set(key, JSON.stringify({
          days: [...new Set([...previous.days, ...value.days])].sort(),
          seconds: Math.max(previous.seconds, value.seconds),
        }))
        break
      }
      case 'dtl.settings':
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('备份中的设置无效')
        merged.set(key, JSON.stringify(value))
        break
    }
  }
  return merged
}

const noteKey = (note: SentenceNoteRecord) => JSON.stringify([note.sourceType, note.sourceId, note.sentence.trim()])

export async function importBackup(text: string) {
  if (text.length > MAX_BACKUP_TEXT_BYTES) {
    throw new Error('备份文件过大，请拆分后导入')
  }
  const file = JSON.parse(text) as Partial<BackupFile> | LegacyBackup | null
  if (file?.format !== FORMAT || (file.version !== 1 && file.version !== 2)
    || !Array.isArray(file.cards) || !Array.isArray(file.reviews)) {
    throw new Error('不是本应用支持的备份文件')
  }

  const reading = file.version === 2 ? file as Partial<BackupFile> : {}
  const { books = [], bookChapters = [], notes = [], episodes = [], subtitleTranslations = [] } = reading
  if (![books, bookChapters, notes, episodes, subtitleTranslations].every(Array.isArray)) {
    throw new Error('备份中的学习记录无效')
  }
  const playlists = validatePlaylists(reading.playlists ?? [])
  const restoredEpisodes = episodes.map(decodeEpisode)
  const local = readLocalBackup(file.local)
  const previousLocal = new Map<string, string | null>()

  // Deduplicate incoming cards by term, preferring the newest state inside the backup itself.
  const dedupedIncomingCards = new Map<string, CardRecord>()
  for (const rawCard of file.cards as CardRecord[]) {
    if (!rawCard || typeof rawCard.term !== 'string' || !rawCard.term.trim()) continue
    const prev = dedupedIncomingCards.get(rawCard.term)
    dedupedIncomingCards.set(rawCard.term, prev ? mergeCardsNonClobbering(prev, rawCard).card : rawCard)
  }
  const incomingCardList = [...dedupedIncomingCards.values()]

  const counts = { cards: 0, reviews: 0, books: 0, notes: 0, episodes: 0, translations: 0 }
  try {
    await db.transaction('rw', tables, async () => {
      // Never allow an older backup to overwrite newer FSRS card states.
      const existingCards = await db.cards.bulkGet(incomingCardList.map(card => card.term))
      const cardsToPut: CardRecord[] = []
      for (let idx = 0; idx < incomingCardList.length; idx++) {
        const merged = mergeCardsNonClobbering(existingCards[idx], incomingCardList[idx])
        if (merged.changed) cardsToPut.push(merged.card)
      }
      if (cardsToPut.length) await db.cards.bulkPut(cardsToPut)
      counts.cards = cardsToPut.length

      const reviewKey = (r: ReviewRecord) => JSON.stringify([r.term, r.at])
      const existingReviews = new Set((await db.reviews.toArray()).map(reviewKey))
      const reviews = []
      for (const { id: _id, ...review } of file.reviews as ReviewRecord[]) {
        const key = reviewKey(review)
        if (existingReviews.has(key)) continue
        existingReviews.add(key)
        reviews.push(review)
      }
      if (reviews.length) await db.reviews.bulkAdd(reviews)
      counts.reviews = reviews.length

      const existingBooks = await db.books.bulkGet(books.map(book => book.id))
      const restoredBooks = books.filter((book, index) => book.updatedAt >= (existingBooks[index]?.updatedAt ?? 0))
      const restoredBookIds = new Set(restoredBooks.map(book => book.id))
      if (restoredBooks.length) await db.books.bulkPut(restoredBooks)
      const chaptersToPut = bookChapters.filter(chapter => restoredBookIds.has(chapter.bookId))
      if (chaptersToPut.length) await db.bookChapters.bulkPut(chaptersToPut)
      counts.books = restoredBooks.length

      const existingNotes = new Map((await db.notes.toArray()).map(note => [noteKey(note), note]))
      for (const { id: _id, ...note } of notes) {
        const key = noteKey(note)
        const prev = existingNotes.get(key)
        if (prev && prev.updatedAt >= note.updatedAt) continue
        const id = await db.notes.put(prev ? { ...note, id: prev.id } : note)
        existingNotes.set(key, { ...note, id })
        counts.notes++
      }

      const existingEpisodes = await db.customEpisodes.bulkGet(restoredEpisodes.map(episode => episode.slug))
      const newerEpisodes = restoredEpisodes.filter((episode, index) => episode.updatedAt >= (existingEpisodes[index]?.updatedAt ?? 0))
      if (newerEpisodes.length) await db.customEpisodes.bulkPut(newerEpisodes)
      counts.episodes = newerEpisodes.length

      // Old backups omit playlists. Do not replace a newer local edit with an older backup.
      for (const list of playlists) {
        const existing = await db.playlists.get(list.id)
        if (!existing || existing.updatedAt < list.updatedAt) await db.playlists.put(list)
      }

      // Non-clobbering merge for sentence-level subtitle translations
      const validTranslations = subtitleTranslations.filter(
        t => t && typeof t.episodeId === 'string' && Number.isInteger(t.sentenceId) && typeof t.targetLanguage === 'string' && typeof t.translation === 'string' && t.translation.trim(),
      )
      if (validTranslations.length) {
        const keys: [string, number, string][] = validTranslations.map(t => [t.episodeId, t.sentenceId, t.targetLanguage])
        const existingTr = await db.subtitleTranslations.bulkGet(keys)
        const newerTr = validTranslations.filter((row, index) => {
          const prev = existingTr[index]
          return !prev || row.updatedAt >= prev.updatedAt
        })
        if (newerTr.length) await db.subtitleTranslations.bulkPut(newerTr)
        counts.translations = newerTr.length
      }

      for (const [key, value] of local) {
        const previous = localStorage.getItem(key)
        localStorage.setItem(key, value)
        previousLocal.set(key, previous)
      }
    })
  } catch (error) {
    for (const [key, value] of previousLocal) {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    }
    throw error
  }

  for (const key of local.keys()) window.dispatchEvent(new CustomEvent('dtl-storage', { detail: key }))
  notifyCards()
  if (counts.books) notifyBooks()
  if (counts.notes) notifyNotes()
  if (counts.episodes) notifyCustomEpisodes()
  return counts
}
