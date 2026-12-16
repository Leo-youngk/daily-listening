import 'fake-indexeddb/auto'
import { Blob as NodeBlob } from 'node:buffer'
import Dexie from 'dexie'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { exportBackup, importBackup } from '../src/lib/backup'
import { db } from '../src/lib/db'
import { organizeEpisodes, renamePlaylist } from '../src/lib/playlists'
import { deleteCustomEpisode, importYoutubeEpisode } from '../src/lib/podcasts'

const video = {
  videoId: 'abcDEFz1-_3', title: 'Interview', author: 'Test', duration: 1800,
  cover: '', audioUrl: '', sourceUrl: '', hasCaptions: true,
  sentences: [{ i: 0, start: 1, end: 3, en: 'Hello', zh: '你好' }],
}
const slug = 'yt_' + video.videoId
beforeEach(async () => {
  localStorage.clear()
  vi.stubGlobal('Blob', NodeBlob)
  await db.delete()
  await db.open()
})
afterEach(() => vi.unstubAllGlobals())

it('upgrades a v3 library in place, preserving earlier episodes and cached subtitles', async () => {
  await db.delete()
  const legacy = new Dexie('daily-listening')
  legacy.version(3).stores({
    cards: 'term, status, due, addedAt',
    reviews: '++id, term, at',
    books: 'id, updatedAt, addedAt',
    bookChapters: '[bookId+index], bookId',
    notes: '++id, sourceType, sourceId, createdAt',
    customEpisodes: 'slug, addedAt, date',
    aiCache: 'key, expiresAt',
    subtitleTranslations: '[episodeId+sentenceId+targetLanguage], episodeId, [episodeId+targetLanguage], updatedAt',
  })
  const ep = { ...video, slug, addedAt: 1, updatedAt: 2 }
  const translated = { episodeId: slug, sentenceId: 0, targetLanguage: 'zh', translation: '你好' }
  await legacy.table('customEpisodes').add(ep)
  await legacy.table('subtitleTranslations').add(translated)
  legacy.close()
  await db.open()
  expect(await db.playlists.count()).toBe(0)
  expect(await db.customEpisodes.get(slug)).toEqual(ep)
  expect(await db.subtitleTranslations.toArray()).toEqual([translated])
})

it('supports multi-list membership, idempotent batch moves, and non-destructive list deletion', async () => {
  const record = await importYoutubeEpisode(video)
  const first = (await organizeEpisodes([slug], new Map(), '  访谈  '))!
  const other = (await organizeEpisodes([], new Map(), '精听'))!
  await organizeEpisodes([slug, 'bbc', slug], new Map([[other.id, true]]))
  await organizeEpisodes([slug, 'bbc'], new Map([[other.id, true]]))
  expect((await db.playlists.get(first.id))?.slugs).toEqual([slug])
  expect((await db.playlists.get(other.id))?.slugs).toEqual([slug, 'bbc'])
  await organizeEpisodes([slug], new Map([[first.id, false], [other.id, true]]))
  expect((await db.playlists.get(first.id))?.slugs).toEqual([])
  await db.playlists.delete(other.id)
  expect(await db.customEpisodes.get(slug)).toEqual(record)
})

it('rolls back an incomplete move or stale import instead of losing or misclassifying an episode', async () => {
  const list = (await organizeEpisodes([slug], new Map(), '访谈'))!
  await expect(organizeEpisodes([slug], new Map([[list.id, false], ['missing', true]]))).rejects.toThrow()
  await expect(organizeEpisodes([slug], new Map([[list.id, false]]), ' 访谈')).rejects.toThrow()
  expect((await db.playlists.get(list.id))?.slugs).toEqual([slug])
  await expect(importYoutubeEpisode(video, 'missing')).rejects.toThrow()
  expect(await db.customEpisodes.count()).toBe(0)
})

it('keeps membership on transcript refresh, removes only the deleted episode, restores backups safely', async () => {
  const list = (await organizeEpisodes(['bbc'], new Map(), 'A'))!
  await importYoutubeEpisode(video, list.id)
  await importYoutubeEpisode({ ...video, title: 'Updated title' })
  const backup = await (await exportBackup()).text()
  await db.delete()
  await db.open()
  await importBackup(backup)
  await renamePlaylist(list.id, 'B')
  await importBackup(backup)
  expect(await db.playlists.toArray()).toEqual([expect.objectContaining({ title: 'B', slugs: [slug, 'bbc'] })])
  expect((await db.customEpisodes.get(slug))?.title).toBe('Updated title')
  await deleteCustomEpisode(slug)
  expect((await db.playlists.get(list.id))?.slugs).toEqual(['bbc'])
  expect(await db.customEpisodes.count()).toBe(0)
})
