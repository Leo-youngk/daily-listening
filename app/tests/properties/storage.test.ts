import 'fake-indexeddb/auto'
import fc from 'fast-check'
import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, expect, it, vi } from 'vitest'
import { exportBackup, importBackup } from '../../src/lib/backup'
import { db } from '../../src/lib/db'
import { importYoutubeEpisode } from '../../src/lib/podcasts'

const progress = fc.record({ pos: fc.nat({ max: 1000 }), duration: fc.nat({ max: 1000 }), updatedAt: fc.nat({ max: 100000 }) })
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear() })

it('P19 legacy backup merges progress by timestamp, unions favorites, and importing twice is idempotent', async () => {
  await fc.assert(fc.asyncProperty(progress, progress, fc.array(fc.string({ maxLength: 10 }), { maxLength: 20 }), async (current, incoming, favorites) => {
    localStorage.clear()
    localStorage.setItem('dtl.progress', JSON.stringify({ test: current }))
    localStorage.setItem('dtl.favorites', JSON.stringify(['existing']))
    const backup = JSON.stringify({ format: 'daily-listening-backup', version: 1, cards: [], reviews: [], local: {
      'dtl.progress': JSON.stringify({ test: incoming }), 'dtl.favorites': JSON.stringify(favorites),
    } })
    await importBackup(backup)
    const first = { progress: localStorage.getItem('dtl.progress'), favorites: localStorage.getItem('dtl.favorites') }
    expect(JSON.parse(first.progress!).test).toEqual(incoming.updatedAt >= current.updatedAt ? incoming : current)
    expect(JSON.parse(first.favorites!)).toEqual([...new Set(['existing', ...favorites])])
    await importBackup(backup)
    expect(localStorage.getItem('dtl.progress')).toBe(first.progress)
    expect(localStorage.getItem('dtl.favorites')).toBe(first.favorites)
  }), { numRuns: 75 })
})

it('P20 full backup round trips arbitrary binary audio, books and chapters without byte loss', async () => {
  vi.stubGlobal('Blob', NodeBlob)
  await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 10000 }), fc.string({ minLength: 1, maxLength: 100 }), async (bytes, title) => {
    await Promise.all([db.books.clear(), db.bookChapters.clear(), db.notes.clear(), db.customEpisodes.clear()])
    const book = { id: 'book', title, author: 'Test', format: 'epub' as const, coverAccent: '#fff', chapterCount: 1, wordCount: 2, currentChapter: 0, chapterProgress: 0.5, progressPct: 50, addedAt: 1, updatedAt: 2 }
    const chapter = { bookId: 'book', index: 0, title, paragraphs: [title], wordCount: 2 }
    const episode = { slug: 'local', title, show: 'Local', speaker: '', date: '2026-12-06', duration: 1, cover: '', audioUrl: '', localAudioBlob: new Blob([bytes], { type: 'audio/wav' }), sentences: [], keywords: [], addedAt: 1, updatedAt: 2 }
    await db.books.put(book); await db.bookChapters.put(chapter); await db.customEpisodes.put(episode)
    const backup = await (await exportBackup()).text()
    await db.books.clear(); await db.bookChapters.clear(); await db.customEpisodes.clear()
    await importBackup(backup)
    expect(await db.books.get('book')).toEqual(book)
    expect(await db.bookChapters.get(['book', 0])).toEqual(chapter)
    const restored = (await db.customEpisodes.get('local'))!.localAudioBlob!
    expect(restored.type).toBe('audio/wav')
    expect(new Uint8Array(await restored.arrayBuffer())).toEqual(bytes)
  }), { numRuns: 40 })
})

it('P21 refreshing imported captions preserves every existing Chinese line and uses one record', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 80 }), fc.constantFrom('', ' ', '\n'), async (translated, blank) => {
    await db.customEpisodes.clear()
    const sentences = translated.map((done, i) => ({ i, start: i * 2, end: i * 2 + 1, en: `Line ${i}.`, zh: done ? `中文${i}` : '' }))
    const video = { videoId: '-d1dvrj_fMk', title: 'Test', author: 'Test', duration: 3600, cover: '', audioUrl: '', sourceUrl: 'https://youtu.be/-d1dvrj_fMk', hasCaptions: true, sentences }
    await importYoutubeEpisode(video)
    const refreshed = await importYoutubeEpisode({ ...video, sentences: sentences.map(s => ({ ...s, zh: blank })) })
    expect(refreshed.sentences).toEqual(sentences)
    expect(await db.customEpisodes.count()).toBe(1)
    const empty = await importYoutubeEpisode({ ...video, sentences: [], hasCaptions: false })
    expect(empty.sentences).toEqual(sentences)
  }), { numRuns: 75 })
})

it('P43 book progress remains finite and bounded for out-of-range chapter and scroll inputs', async () => {
  const { updateBookProgress } = await import('../../src/lib/books')
  await db.books.put({ id: 'progress', title: 'Test', author: '', format: 'txt', coverAccent: '', chapterCount: 2, wordCount: 10, currentChapter: 0, chapterProgress: 0, progressPct: 0, addedAt: 1, updatedAt: 1 })
  await fc.assert(fc.asyncProperty(fc.integer({ min: -30, max: 30 }), fc.integer({ min: 0, max: 20 }), fc.oneof(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.constantFrom(NaN, Infinity, -Infinity)), async (chapter, total, scroll) => {
    await updateBookProgress('progress', chapter, scroll, total)
    const book = (await db.books.get('progress'))!
    expect(book.currentChapter).toBeGreaterThanOrEqual(0)
    expect(book.currentChapter).toBeLessThanOrEqual(Math.max(0, total - 1))
    expect(book.chapterProgress).toBeGreaterThanOrEqual(0)
    expect(book.chapterProgress).toBeLessThanOrEqual(1)
    expect(book.progressPct).toBeGreaterThanOrEqual(0)
    expect(book.progressPct).toBeLessThanOrEqual(100)
  }), { numRuns: 75 })
})
