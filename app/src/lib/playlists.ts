import { db } from './db'
import type { Playlist } from './db'

export const MAX_LIST_TITLE = 48

function cleanTitle(value: string) {
  const title = value.trim().replace(/\s+/g, ' ')
  if (!title || title.length > MAX_LIST_TITLE) throw new Error('请填写 1 至 48 个字的听单名称')
  return title
}

async function uniqueTitle(value: string, exceptId?: string) {
  const title = cleanTitle(value)
  const duplicate = await db.playlists.filter(p => p.id !== exceptId && p.title.toLowerCase() === title.toLowerCase()).first()
  if (duplicate) throw new Error('已有同名听单，请换个名称')
  return title
}

export async function renamePlaylist(id: string, value: string) {
  await db.transaction('rw', db.playlists, async () => {
    const title = await uniqueTitle(value, id)
    if (!await db.playlists.update(id, { title, updatedAt: Date.now() })) throw new Error('听单已不存在')
  })
}

/** Only change lists explicitly touched in the picker, preserving mixed selections and edits from other tabs. */
export async function organizeEpisodes(slugs: string[], changes: ReadonlyMap<string, boolean>, createTitle?: string) {
  return db.transaction('rw', db.playlists, async () => {
    const selected = new Set(slugs)
    for (const [id, include] of changes) {
      const list = await db.playlists.get(id)
      if (!list) throw new Error('有听单已被删除，请重新选择')
      const known = new Set(list.slugs)
      const next = include
        ? [...Array.from(selected).filter(slug => !known.has(slug)), ...list.slugs]
        : list.slugs.filter(slug => !selected.has(slug))
      if (next.length !== list.slugs.length) await db.playlists.update(id, { slugs: next, updatedAt: Date.now() })
    }
    if (createTitle !== undefined) {
      const title = await uniqueTitle(createTitle)
      const list: Playlist = { id: crypto.randomUUID(), title, slugs: [...selected], updatedAt: Date.now() }
      await db.playlists.add(list)
      return list
    }
  })
}

export function validatePlaylists(input: Playlist[]) {
  if (!Array.isArray(input)) throw new Error('备份中的听单无效')
  return input.map(item => {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.title !== 'string'
      || !Number.isFinite(item.updatedAt) || !Array.isArray(item.slugs)
      || item.slugs.some(slug => typeof slug !== 'string' || !slug)) throw new Error('备份中的听单无效')
    return { id: item.id, title: cleanTitle(item.title), slugs: [...new Set(item.slugs)], updatedAt: item.updatedAt }
  })
}
