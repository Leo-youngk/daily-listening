import { useState } from 'react'
import { CheckIcon, MinusIcon, PlusIcon } from 'lucide-react'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './ui/sheet'
import { db } from '../lib/db'
import type { Playlist } from '../lib/db'
import { MAX_LIST_TITLE, organizeEpisodes, renamePlaylist } from '../lib/playlists'
import { deleteCustomEpisode } from '../lib/podcasts'

export type PlaylistAction =
  | { type: 'organize'; slugs: string[]; title?: string }
  | { type: 'create' }
  | { type: 'delete' | 'rename'; list: Playlist }
  | { type: 'removeImport'; slug: string; title: string }

const labels = { create: '新建听单', rename: '重命名听单', delete: '删除听单', removeImport: '删除导入节目', organize: '整理到听单' }

export function PlaylistSheet({ action, playlists, onClose, onSaved }: {
  action: PlaylistAction
  playlists: Playlist[]
  onClose: () => void
  onSaved: (message: string, created?: Playlist) => void
}) {
  const editing = action.type === 'organize'
  const deleting = action.type === 'delete' || action.type === 'removeImport'
  const [name, setName] = useState(action.type === 'rename' ? action.list.title : '')
  const [creating, setCreating] = useState(!playlists.length || action.type === 'create')
  const [changes, setChanges] = useState(new Map<string, boolean>())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const showInput = action.type === 'rename' || action.type === 'create' || (editing && creating)
  const filtered = playlists.filter(list => list.title.toLowerCase().includes(query.toLowerCase().trim()))
  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      switch (action.type) {
        case 'removeImport':
          await deleteCustomEpisode(action.slug)
          onSaved('已从资料库删除')
          break
        case 'delete':
          await db.playlists.delete(action.list.id)
          onSaved('听单已删除，节目仍在资料库')
          break
        case 'rename':
          await renamePlaylist(action.list.id, name)
          onSaved('已重命名')
          break
        default: {
          const created = await organizeEpisodes(editing ? action.slugs : [], changes, showInput ? name : undefined)
          onSaved(created ? '已新建「' + created.title + '」' : '已更新听单', created)
        }
      }
    } catch (e) {
      setError(e instanceof Error && /^[\u3400-\u9fff]/.test(e.message) ? e.message : '没能保存，请检查设备存储后重试')
      setBusy(false)
    }
  }
  return (
    <Sheet open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <SheetContent side="bottom" className="app-sheet playlist-sheet" onOpenAutoFocus={e => {
        if (!showInput) e.preventDefault()
      }}>
        <SheetTitle className="app-sheet-title">{labels[action.type]}</SheetTitle>
        <form onSubmit={e => { e.preventDefault(); void submit() }} className="app-sheet-body vertical-scroll no-scrollbar">
          <SheetDescription className="playlist-summary">
            {action.type === 'delete' ? '只删除「' + action.list.title + '」听单，节目仍留在资料库。'
              : action.type === 'removeImport' ? '从本机资料库和所有听单中删除「' + action.title + '」及字幕。此操作无法撤销。'
              : editing ? (action.title || '已选 ' + action.slugs.length + ' 期') + ' · 可加入多个听单，取消勾选即可移出。'
              : '听单名称'}
          </SheetDescription>
          {editing && !!playlists.length && <button type="button" className="library-link" aria-expanded={creating}
            onClick={() => setCreating(!creating)}>{creating ? '取消新建' : <><PlusIcon /> 新建听单</>}</button>}
          {showInput && <input className="playlist-input" aria-label="听单名称" placeholder="例如：通勤精听"
            autoFocus value={name} required maxLength={MAX_LIST_TITLE} onChange={e => setName(e.target.value)} />}
          {editing && playlists.length > 7 && <input type="search" value={query} className="playlist-input" placeholder="搜索听单"
            aria-label="搜索听单" onChange={e => setQuery(e.target.value)} />}
          {editing && filtered.map(list => {
            const members = new Set(list.slugs)
            const hits = action.slugs.filter(slug => members.has(slug)).length
            const checked = changes.get(list.id) ?? (hits === 0 ? false : hits === action.slugs.length ? true : 'mixed')
            return <button type="button" key={list.id} className="playlist-option" role="checkbox" aria-checked={checked}
              onClick={() => setChanges(new Map(changes).set(list.id, checked !== true))}>
              <span className="playlist-check">{checked === true ? <CheckIcon /> : checked === 'mixed' ? <MinusIcon /> : null}</span>
              <span className="truncate">{list.title}</span>
            </button>
          })}
          {editing && query && !filtered.length && <p className="playlist-summary">没有匹配的听单</p>}
          <div className="playlist-submit">
            {error && <p role="alert" className="pod-err">{error}</p>}
            <button type="submit" className="pill-button is-wide" disabled={busy || (showInput ? !name.trim() : editing && !changes.size)}>
              {busy ? '保存中…' : deleting ? '确认删除' : creating && editing ? '新建并加入' : '保存'}
            </button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  )
}
