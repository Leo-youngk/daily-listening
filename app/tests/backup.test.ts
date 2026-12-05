import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Blob as NodeBlob } from 'node:buffer'
import { exportBackup, importBackup } from '../src/lib/backup'
import { db } from '../src/lib/db'

beforeEach(async () => {
  vi.stubGlobal('Blob', NodeBlob)
  localStorage.clear()
  await db.delete()
  await db.open()
})

afterEach(() => vi.unstubAllGlobals())

describe('learning backups', () => {
  it('round trips library data, progress, notes and the bytes of a locally imported episode', async () => {
    const book = {
      id: 'test-book', title: 'Test book', author: 'Test', format: 'epub' as const, coverAccent: '#fff',
      chapterCount: 1, wordCount: 6, currentChapter: 0, chapterProgress: 0.75, progressPct: 75,
      addedAt: 1, updatedAt: 4,
    }
    const chapter = { bookId: book.id, index: 0, title: 'Preface', paragraphs: ['For those who keep listening.'], wordCount: 5 }
    const note = {
      sourceType: 'book' as const, sourceId: book.id, sourceTitle: book.title, sentence: 'For those who keep listening.',
      translation: '致坚持聆听的人。', backbone: '', clauses: [], keyPhrases: [], nuance: '', createdAt: 2, updatedAt: 3,
    }
    const episode = {
      slug: 'local_test', title: 'Recording', show: 'Local', speaker: 'Test', date: '2026-12-05', duration: 10,
      cover: '', audioUrl: '', localAudioBlob: new Blob(['audio bytes'], { type: 'audio/wav' }),
      sentences: [], keywords: [], addedAt: 1, updatedAt: 3,
    }
    await db.books.put(book)
    await db.bookChapters.put(chapter)
    await db.notes.add(note)
    await db.customEpisodes.put(episode)
    localStorage.setItem('dtl.progress', JSON.stringify({ local_test: { pos: 8, duration: 10, updatedAt: 3 } }))
    const backup = await (await exportBackup()).text()

    await db.delete()
    await db.open()
    localStorage.clear()
    const result = await importBackup(backup)
    expect(result).toMatchObject({ books: 1, notes: 1, episodes: 1 })
    expect(await db.books.get(book.id)).toEqual(book)
    expect(await db.bookChapters.get([book.id, 0])).toEqual(chapter)
    expect(await db.notes.toArray()).toEqual([expect.objectContaining(note)])
    const restored = await db.customEpisodes.get(episode.slug)
    expect(await restored!.localAudioBlob!.text()).toBe(await episode.localAudioBlob.text())
    expect(restored!.localAudioBlob!.type).toBe(episode.localAudioBlob.type)
    expect(JSON.parse(localStorage.getItem('dtl.progress')!).local_test.pos).toBe(8)
    await importBackup(backup)
    expect(await db.notes.count()).toBe(1)
  })

  it('imports version 1 without overwriting a newer listening position or another favorite', async () => {
    localStorage.setItem('dtl.progress', JSON.stringify({ bbc: { pos: 80, duration: 100, updatedAt: 4 } }))
    localStorage.setItem('dtl.favorites', JSON.stringify(['current']))
    const oldBackup = {
      format: 'daily-listening-backup', version: 1, cards: [], reviews: [],
      local: {
        'dtl.progress': JSON.stringify({ bbc: { pos: 20, duration: 100, updatedAt: 2 } }),
        'dtl.favorites': JSON.stringify(['old']),
      },
    }
    await importBackup(JSON.stringify(oldBackup))
    expect(JSON.parse(localStorage.getItem('dtl.progress')!).bbc.pos).toBe(80)
    expect(JSON.parse(localStorage.getItem('dtl.favorites')!)).toEqual(['current', 'old'])
  })
})
