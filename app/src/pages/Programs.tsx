import '../components/playlist.css'
import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { liveQuery } from 'dexie'
import {
  CheckIcon, ChevronDownIcon, FilmIcon, HeartIcon, InboxIcon,
  LibraryIcon, ListMusicIcon, ListPlusIcon, PlayIcon, PlusIcon, XIcon,
} from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { useCatalog, usePlayer, usePlayerActions } from '../store/PlayerContext'
import { useCards } from '../hooks/useCards'
import { navigate } from '../hooks/useHashRoute'
import TalkCard from '../components/TalkCard'
import Cover from '../components/Cover'
import PodcastImportSheet from '../components/PodcastImportSheet'
import { PlaylistSheet } from '../components/PlaylistSheet'
import type { PlaylistAction } from '../components/PlaylistSheet'
import ActionMenu, { MenuItem } from '../components/ActionMenu'
import IosSearchBar from '../components/ios/IosSearchBar'
import { IosLargeHeader } from '../components/ios/IosWidgets'
import { isFinished, loadFavorites, loadProgress } from '../lib/storage'
import { db } from '../lib/db'
import { organizeEpisodes } from '../lib/playlists'
import type { Playlist } from '../lib/db'
import { loadEpisodeWords, loadWordbook } from '../lib/wordbook'
import type { BookWord } from '../lib/wordbook'
import { SERIES } from '../lib/types'
import type { Series } from '../lib/types'

type Channel = 'all' | Series | 'videos' | 'unfiled' | 'favorites'
type Filter = 'all' | 'unlistened' | 'finished'
const CHANNELS: [Channel, string][] = [['all', '全部节目'], ...SERIES.map(s => [s.key, s.name] as [Channel, string]),
  ['videos', '全部视频'], ['unfiled', '未分类'], ['favorites', '我的收藏']]
const FILTERS: [Filter, string][] = [['all', '全部'], ['unlistened', '未听'], ['finished', '已听完']]
const PAGE = 40
const parseChannel = (value?: string | null): Channel =>
  CHANNELS.some(([key]) => key === value) ? value as Channel : 'all'
const parseFilter = (value?: string | null): Filter =>
  FILTERS.some(([key]) => key === value) ? value as Filter : 'all'

export default function Programs({ query }: { query?: URLSearchParams }) {
  const { manifest, manifestReady, manifestError, reloadManifest } = useCatalog()
  const player = usePlayer()
  const { playTalk } = usePlayerActions()
  const { cards } = useCards()
  const [channel, setChannel] = useState(parseChannel(query?.get('tab')))
  const [filter, setFilter] = useState(parseFilter(query?.get('filter')))
  const [keyword, setKeyword] = useState('')
  const q = useDeferredValue(keyword).trim().toLowerCase()
  const [limit, setLimit] = useState(PAGE)
  const [vocab, setVocab] = useState<{ words: BookWord[]; episodes: Record<string, number[]> } | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [readError, setReadError] = useState(false)
  const [listId, setListId] = useState(query?.get('list') ?? '')
  const [action, setAction] = useState<PlaylistAction>()
  const [selection, setSelection] = useState<Set<string> | null>(null)
  const [addingTo, setAddingTo] = useState<Playlist>()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const current = playlists.find(p => p.id === listId)

  useEffect(() => {
    if (!query || !query.toString()) return // retain filters when coming back from a different tab
    setChannel(parseChannel(query.get('tab')))
    setFilter(parseFilter(query.get('filter')))
    setListId(query.get('list') ?? '')
  }, [query])

  useEffect(() => {
    if (typeof indexedDB === 'undefined') return
    const sub = liveQuery(() => db.playlists.orderBy('updatedAt').reverse().toArray()).subscribe({
      next: lists => { setPlaylists(lists); setReadError(false) },
      error: () => setReadError(true),
    })
    return () => sub.unsubscribe()
  }, [])

  useEffect(() => {
    if (!notice) return
    const timeout = setTimeout(() => setNotice(''), 2400)
    return () => clearTimeout(timeout)
  }, [notice])

  useEffect(() => {
    Promise.all([loadWordbook(), loadEpisodeWords()])
      .then(([words, episodes]) => setVocab({ words, episodes }))
      .catch(error => {
        console.error('wordbook load failed, hiding learning hits', error)
        setVocab(null)
      })
  }, [])

  const hits = useMemo(() => {
    const out: Record<string, number> = {}
    if (!vocab) return out
    const learning = new Set([...cards.values()].filter(c => c.status === 'learning').map(c => c.term))
    if (!learning.size) return out
    for (const [slug, indices] of Object.entries(vocab.episodes)) {
      out[slug] = indices.filter(k => learning.has(vocab.words[k]?.word)).length
    }
    return out
  }, [vocab, cards])

  const progress = loadProgress()
  const favorites = loadFavorites()
  const bySlug = useMemo(() => new Map(manifest.map(m => [m.slug, m])), [manifest])
  const groups = useMemo(() => {
    const filed = new Set(playlists.flatMap(p => p.slugs))
    return {
      imported: new Set(manifest.filter(m => m.isCustom).map(m => m.slug)),
      videos: new Set(manifest.filter(m => m.youtubeId).map(m => m.slug)),
      unfiled: new Set(manifest.filter(m => m.isCustom && !filed.has(m.slug)).map(m => m.slug)),
      favorites: new Set(favorites.filter(s => bySlug.has(s))),
    }
  }, [manifest, playlists, favorites, bySlug])

  const list = useMemo(() => {
    // The catalog already orders imports by addedAt. Re-sorting by publication date buried fresh imports.
    const source = current ? current.slugs.flatMap(slug => bySlug.get(slug) ?? []) : manifest
    return source
      .filter(m => {
        if (channel === 'all' || current) return true
        if (channel === 'videos' || channel === 'unfiled' || channel === 'favorites' || channel === 'imported') return groups[channel].has(m.slug)
        return m.category === channel
      })
      .filter(m => filter === 'all' || (filter === 'finished' ? isFinished(progress[m.slug]) : !progress[m.slug]?.pos))
      .filter(m => !q || [m.title, m.show, m.speaker].some(text => text?.toLowerCase().includes(q)))
      .sort((a, b) => {
        if (current) return 0
        if (a.isCustom || b.isCustom) return Number(!!b.isCustom) - Number(!!a.isCustom)
        return Number(isFinished(progress[a.slug])) - Number(isFinished(progress[b.slug])) || b.date.localeCompare(a.date)
      })
  }, [manifest, channel, current, bySlug, groups, filter, q, progress])
  const resumeItem = !q && !current && channel === 'all' && filter === 'all' && !selection
    ? list.filter(m => progress[m.slug]?.pos > 3 && !isFinished(progress[m.slug]))
      .sort((a, b) => progress[b.slug].updatedAt - progress[a.slug].updatedAt)[0]
    : null
  const choose = (next: Channel, nextFilter: Filter = 'all', id = '') => {
    setChannel(next)
    setFilter(nextFilter)
    setListId(id)
    setLimit(PAGE)
    setSelection(null)
    setAddingTo(undefined)
    const params: Record<string, string> = {}
    if (id) params.list = id
    if (next !== 'all') params.tab = next
    if (nextFilter !== 'all') params.filter = nextFilter
    navigate('/programs', params, { replace: true, motion: 'none' })
  }
  const openList = (id: string) => {
    setKeyword('')
    choose('all', 'all', id === listId ? '' : id)
  }
  const selectFor = (target: Playlist) => {
    setKeyword('')
    choose('all')
    setAddingTo(target)
    setSelection(new Set())
  }
  const saveSelection = async () => {
    if (!selection?.size || saving) return
    if (!addingTo) return setAction({ type: 'organize', slugs: [...selection] })
    setSaving(true)
    try {
      await organizeEpisodes([...selection], new Map([[addingTo.id, true]]))
      setNotice('已加入「' + addingTo.title + '」')
      openList(addingTo.id)
    } catch {
      setNotice('未能加入，请确认听单仍存在或稍后重试')
    } finally {
      setSaving(false)
    }
  }
  const quick = [
    ['videos', '全部视频', FilmIcon], ['unfiled', '未分类', InboxIcon],
    ['favorites', '收藏', HeartIcon], ['imported', '已导入', LibraryIcon],
  ] as const
  const displayedLists = playlists.filter(p => !q || p.title.toLowerCase().includes(q))
  const allSelected = selection && list.length > 0 && list.every(m => selection.has(m.slug))
  const heading = current?.title ?? CHANNELS.find(([key]) => key === channel)?.[1]
  const ready = manifestReady || manifest.length > 0

  return (
    <div className="page programs-page tab-top">
      <IosLargeHeader title="资料库" action={
        <button type="button" className="ios-tint-btn" onClick={() => setImportOpen(true)} aria-label="搜索或导入播客和视频">
          <PlusIcon /> 导入
        </button>
      } />
      <IosSearchBar value={keyword} onChange={v => { setKeyword(v); setLimit(PAGE) }}
        placeholder="搜索节目、频道或听单" ariaLabel="搜索节目标题" />

      {!selection && <>
        <div className="library-quick" aria-label="快捷分类">
          {quick.map(([key, label, Icon]) => <button key={key} aria-pressed={!current && channel === key}
            onClick={() => choose(channel === key ? 'all' : key)}>
            <Icon /><span>{label}</span><small>{groups[key].size}</small>
          </button>)}
        </div>
        {readError && <p className="pod-err" role="alert">暂时无法读取本机听单，请重新打开应用</p>}
        {(!q || displayedLists.length > 0) && <section aria-label="我的听单">
          <div className="library-head">
            {playlists.length > 0 ? <h3>我的听单</h3> : <span className="library-hint">把节目按主题分组</span>}
            <button className="library-link" onClick={() => setAction({ type: 'create' })}><PlusIcon /> 新建听单</button>
          </div>
          {displayedLists.length > 0 && <div className="library-albums horizontal-scroll no-scrollbar">
            {displayedLists.map(p => {
              const items = p.slugs.flatMap(slug => bySlug.get(slug) ?? [])
              const covers = items.filter(m => m.cover).slice(0, 4)
              return <button key={p.id} aria-pressed={current?.id === p.id} onClick={() => openList(p.id)}>
                <span className="library-art" aria-hidden>
                  <ListMusicIcon />
                  {covers.slice(0, covers.length === 4 ? 4 : 1).map(item =>
                    <Cover key={item.slug} src={item.cover} className="library-art-image" />)}
                </span>
                <strong>{p.title}</strong>
                <small>{items.length} 期</small>
              </button>
            })}
          </div>}
        </section>}
        {resumeItem && <button className="library-resume" onClick={() => { playTalk(resumeItem.slug); navigate('/talk/' + resumeItem.slug) }}>
          <PlayIcon /><span>继续收听</span><strong>{resumeItem.title}</strong>
        </button>}
      </>}

      {selection ? (
        <div className="library-batch">
          <button className="library-link" disabled={saving} onClick={() => {
            if (addingTo) openList(addingTo.id)
            else setSelection(null)
          }}>取消</button>
          <button className="library-link" disabled={saving} onClick={() => {
            const next = new Set(selection)
            for (const m of list) { if (allSelected) next.delete(m.slug); else next.add(m.slug) }
            setSelection(next)
          }}>{allSelected ? '取消全选' : '全选'}</button>
          <button className="library-link" disabled={!selection.size || saving} onClick={() => void saveSelection()}>
            <span className="truncate">{addingTo ? '加入 ' + addingTo.title : '整理到听单'}</span> ({selection.size})
          </button>
        </div>
      ) : <div className="library-head">
        {(current || channel !== 'all') && <button className="library-clear" aria-label="返回全部节目" onClick={() => choose('all')}><XIcon /></button>}
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger className="library-heading" aria-label="筛选节目">
            <span className="truncate">{heading}{filter !== 'all' ? ' · ' + FILTERS.find(([key]) => key === filter)?.[1] : ''}</span>
            <ChevronDownIcon aria-hidden />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content className="app-menu" align="start" sideOffset={6}>
            <DropdownMenu.Label className="quiet-menu-label">收听状态</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={filter} onValueChange={v => choose(channel, parseFilter(v), listId)}>
              {FILTERS.map(([key,label]) => <DropdownMenu.RadioItem key={key} value={key} className="app-menu-item">
                {label}<DropdownMenu.ItemIndicator><CheckIcon /></DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
            <DropdownMenu.Separator className="quiet-menu-separator" />
            <DropdownMenu.Label className="quiet-menu-label">频道</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={current ? '' : channel} onValueChange={v => choose(parseChannel(v))}>
              {CHANNELS.map(([key,label]) => <DropdownMenu.RadioItem key={key} value={key} className="app-menu-item">
                {label}<DropdownMenu.ItemIndicator><CheckIcon /></DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
        {ready && <small>{list.length} 期</small>}
        {!!list.length && <button type="button" className="library-link" onClick={() => setSelection(new Set())}>选择</button>}
        {current && <ActionMenu label="管理听单">
          <MenuItem className="app-menu-item" onSelect={() => selectFor(current)}>从资料库添加</MenuItem>
          <MenuItem className="app-menu-item" onSelect={() => setImportOpen(true)}>导入到此听单</MenuItem>
          <MenuItem className="app-menu-item" onSelect={() => setAction({ type: 'rename', list: current })}>重命名</MenuItem>
          <MenuItem className="app-menu-item text-destructive" onSelect={() => setAction({ type: 'delete', list: current })}>删除听单</MenuItem>
        </ActionMenu>}
      </div>}

      {manifestError && <p className="library-warning">内置节目载入失败。<button onClick={reloadManifest}>重新加载</button></p>}
      {!ready ? (
        <div className="episode-list" aria-busy>
          {[0, 1, 2, 3, 4, 5].map(i => <div key={i} className="episode-row-skeleton"><i className="skeleton" /><i className="skeleton" /></div>)}
        </div>
      ) : list.length === 0 ? (
        <div className="page-status">
          <p>{q ? '没有匹配的节目' : filter !== 'all' ? '没有符合条件的节目' : current ? '听单里还没有节目'
            : channel === 'unfiled' ? '没有待分类的导入节目' : channel === 'videos' ? '还没有导入视频' : '暂无节目'}</p>
          {!q && current && <button className="library-link" onClick={() => selectFor(current)}>从资料库添加</button>}
          {!q && filter === 'all' && (current || channel === 'videos' || channel === 'imported') &&
            <button className="pill-button is-small" onClick={() => setImportOpen(true)}>{current ? '导入到此听单' : '搜索并导入'}</button>}
        </div>
      ) : (
        <>
          <div className="episode-list">
            {list.slice(0, limit).map(item => (
              <div key={item.slug} className="episode-row-wrap">
                <TalkCard
                  item={item}
                  learningHits={hits[item.slug]}
                  showSeries={channel === 'all' || channel === 'featured' || !!item.isCustom || channel === 'favorites'}
                  nowPlaying={player.slug === item.slug ? (player.playing ? 'playing' : 'paused') : undefined}
                  selection={selection ? { selected: selection.has(item.slug), toggle: () => {
                    const next = new Set(selection)
                    if (next.has(item.slug)) next.delete(item.slug)
                    else next.add(item.slug)
                    setSelection(next)
                  } } : undefined}
                />
                {!selection && <ActionMenu label={'管理节目 ' + item.title}>
                  <MenuItem className="app-menu-item" onSelect={() => setAction({ type: 'organize', slugs: [item.slug], title: item.title })}>整理到听单 <ListPlusIcon /></MenuItem>
                  {item.isCustom && <MenuItem className="app-menu-item text-destructive" onSelect={() =>
                    setAction({ type: 'removeImport', slug: item.slug, title: item.title })}>从资料库删除</MenuItem>}
                </ActionMenu>}
              </div>
            ))}
          </div>
          {list.length > limit && (
            <button className="list-more" onClick={() => setLimit(n => n + PAGE)}>
              再显示 {Math.min(PAGE, list.length - limit)} 期（共 {list.length}）
            </button>
          )}
        </>
      )}

      {notice && <div className="library-notice" role="status">{notice}</div>}
      {action && <PlaylistSheet action={action} playlists={playlists} onClose={() => setAction(undefined)}
        onSaved={(message, created) => {
          if (action.type === 'delete') choose('all')
          if (created && action.type === 'create') openList(created.id)
          setNotice(message)
          setAction(undefined)
          setSelection(null)
        }} />}
      {importOpen && <PodcastImportSheet open onClose={() => setImportOpen(false)} playlists={playlists}
        defaultPlaylist={current?.id} preferVideo={channel === 'videos'} />}
    </div>
  )
}
