import { db, notifyBooks, notifyCards, notifyCustomEpisodes, notifyNotes } from './db'
import type { BookChapterRecord, BookRecord, CardRecord, CustomEpisodeRecord, ReviewRecord, SentenceNoteRecord } from './db'
import { loadFavorites, loadProgress, loadStats } from './storage'
import type { ProgressMap } from './types'

const LOCAL_KEYS = ['dtl.progress', 'dtl.favorites', 'dtl.stats', 'dtl.settings'] as const
const FORMAT = 'daily-listening-backup'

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
}

async function encodeAudio(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`
}

function decodeEpisode({ localAudio, ...episode }: BackupEpisode): CustomEpisodeRecord {
  if (localAudio === undefined) return episode
  const match = /^data:([^,]*);base64,([A-Za-z0-9+/=]*)$/.exec(localAudio)
  if (!match) throw new Error('备份中的本地音频已损坏')
  const decoded = atob(match[2])
  const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0))
  return { ...episode, localAudioBlob: new Blob([bytes], { type: match[1] }) }
}

const tables = [db.cards, db.reviews, db.books, db.bookChapters, db.notes, db.customEpisodes]

export async function exportBackup(): Promise<Blob> {
  const [cards, reviews, books, bookChapters, notes, customEpisodes] = await db.transaction('r', tables, () =>
    Promise.all([db.cards.toArray(), db.reviews.toArray(), db.books.toArray(), db.bookChapters.toArray(),
      db.notes.toArray(), db.customEpisodes.toArray()]),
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
  const file: BackupFile = { format: FORMAT, version: 2, exportedAt: new Date().toISOString(),
    cards, reviews, local, books, bookChapters, notes, episodes }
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
  const file = JSON.parse(text) as Partial<BackupFile> | LegacyBackup | null
  if (file?.format !== FORMAT || (file.version !== 1 && file.version !== 2)
    || !Array.isArray(file.cards) || !Array.isArray(file.reviews)) {
    throw new Error('不是本应用支持的备份文件')
  }

  const reading = file.version === 2 ? file as Partial<BackupFile> : {}
  const { books = [], bookChapters = [], notes = [], episodes = [] } = reading
  if (![books, bookChapters, notes, episodes].every(Array.isArray)) throw new Error('备份中的学习记录无效')
  const restoredEpisodes = episodes.map(decodeEpisode)
  const local = readLocalBackup(file.local)
  const previousLocal = new Map<string, string | null>()

  const counts = { cards: file.cards.length, reviews: 0, books: 0, notes: 0, episodes: 0 }
  try {
    await db.transaction('rw', tables, async () => {
      await db.cards.bulkPut(file.cards as CardRecord[])
      const reviewKey = (r: ReviewRecord) => JSON.stringify([r.term, r.at])
      const existingReviews = new Set((await db.reviews.toArray()).map(reviewKey))
      const reviews = []
      for (const { id: _id, ...review } of file.reviews as ReviewRecord[]) {
        const key = reviewKey(review)
        if (existingReviews.has(key)) continue
        existingReviews.add(key)
        reviews.push(review)
      }
      await db.reviews.bulkAdd(reviews)
      counts.reviews = reviews.length

      const existingBooks = await db.books.bulkGet(books.map(book => book.id))
      const restoredBooks = books.filter((book, index) => book.updatedAt >= (existingBooks[index]?.updatedAt ?? 0))
      const restoredBookIds = new Set(restoredBooks.map(book => book.id))
      await db.books.bulkPut(restoredBooks)
      await db.bookChapters.bulkPut(bookChapters.filter(chapter => restoredBookIds.has(chapter.bookId)))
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
      await db.customEpisodes.bulkPut(newerEpisodes)
      counts.episodes = newerEpisodes.length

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
