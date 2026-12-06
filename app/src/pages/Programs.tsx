import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { CheckIcon, ChevronsUpDownIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { useCatalog, usePlayer, usePlayerActions } from '../store/PlayerContext'
import { useCards } from '../hooks/useCards'
import TalkCard from '../components/TalkCard'
import PodcastImportSheet from '../components/PodcastImportSheet'
import IosSearchBar from '../components/ios/IosSearchBar'
import { IosLargeHeader } from '../components/ios/IosWidgets'
import { isFinished, loadProgress } from '../lib/storage'
import { deleteCustomEpisode } from '../lib/podcasts'
import { loadEpisodeWords, loadWordbook } from '../lib/wordbook'
import type { BookWord } from '../lib/wordbook'
import { SERIES } from '../lib/types'
import type { Series } from '../lib/types'

type Channel = 'all' | Series
type Filter = 'all' | 'unlistened' | 'finished'
const CHANNELS: [Channel, string][] = [['all', '全部'], ...SERIES.map(s => [s.key, s.tab] as [Channel, string])]
const FILTERS: [Filter, string][] = [['all', '全部'], ['unlistened', '未听'], ['finished', '已听完']]
const PAGE = 40

function syncUrl(channel: Channel, filter: Filter) {
  const params = new URLSearchParams()
  if (channel !== 'all') params.set('tab', channel)
  if (filter !== 'all') params.set('filter', filter)
  const qs = params.toString()
  const hash = `/programs${qs ? `?${qs}` : ''}`
  if (location.hash.slice(1) !== hash) history.replaceState(null, '', `#${hash}`)
}

const parseChannel = (value?: string | null): Channel =>
  CHANNELS.some(([key]) => key === value) ? value as Channel : 'all'
const parseFilter = (value?: string | null): Filter =>
  FILTERS.some(([key]) => key === value) ? value as Filter : 'all'

/** 节目（打开 App 的第一屏）：搜索 · 继续收听 · 合并筛选 · 单集列表 */
export default function Programs({ query }: { query?: URLSearchParams }) {
  const { manifest, manifestReady, manifestError, reloadManifest } = useCatalog()
  const player = usePlayer()
  const { playTalk } = usePlayerActions()
  const { cards } = useCards()
  const [channel, setChannel] = useState<Channel>(parseChannel(query?.get('tab')))
  const [filter, setFilter] = useState<Filter>(parseFilter(query?.get('filter')))
  const [keyword, setKeyword] = useState('')
  const deferredKeyword = useDeferredValue(keyword)
  const [limit, setLimit] = useState(PAGE)
  const [vocab, setVocab] = useState<{ words: BookWord[]; episodes: Record<string, number[]> } | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [managing, setManaging] = useState(false)

  useEffect(() => {
    const t = query?.get('tab')
    if (t) setChannel(parseChannel(t))
  }, [query])

  useEffect(() => {
    Promise.all([loadWordbook(), loadEpisodeWords()])
      .then(([words, episodes]) => setVocab({ words, episodes }))
      .catch(error => {
        console.error('wordbook load failed, hiding learning hits', error)
        setVocab(null)
      })
  }, [])

  // 每集含多少你在学的词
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
  const resumeItem = useMemo(() => {
    const inProgress = manifest
      .filter(m => progress[m.slug] && !isFinished(progress[m.slug]) && progress[m.slug].pos > 0)
      .sort((a, b) => (progress[b.slug]?.updatedAt ?? 0) - (progress[a.slug]?.updatedAt ?? 0))
    return inProgress[0] ?? manifest.find(m => m.isCustom) ?? null
  }, [manifest, progress])

  const q = deferredKeyword.trim().toLowerCase()
  const list = useMemo(() => {
    return manifest
      .filter(m => channel === 'all' || m.category === channel)
      .filter(m => filter === 'all'
        || (filter === 'finished' ? isFinished(progress[m.slug]) : !progress[m.slug]))
      .filter(m => !q || m.title.toLowerCase().includes(q) || (m.show ?? '').toLowerCase().includes(q))
      // 听完的沉到最后，打开就是还没听的；两段里各自按日期从新到旧
      .sort((a, b) => Number(isFinished(progress[a.slug])) - Number(isFinished(progress[b.slug]))
        || b.date.localeCompare(a.date))
  }, [manifest, channel, filter, q, progress])

  const choose = (next: Channel, nextFilter: Filter) => {
    setChannel(next)
    setFilter(nextFilter)
    setLimit(PAGE)
    syncUrl(next, nextFilter)
  }

  return (
    <div className="page programs-page tab-top">
      <IosLargeHeader
        title="节目"
        action={
          <button
            type="button"
            className="ios-tint-btn"
            onClick={() => setImportOpen(true)}
            aria-label="搜索或导入播客"
          >
            <PlusIcon />
          </button>
        }
      />

      <IosSearchBar
        value={keyword}
        onChange={v => { setKeyword(v); setLimit(PAGE) }}
        placeholder="搜索节目标题"
        ariaLabel="搜索节目标题"
      />

      {!q && resumeItem && <button className="quiet-resume" onClick={() => playTalk(resumeItem.slug)} aria-label={`继续收听 ${resumeItem.title}`}>
        <span>继续收听</span><strong>{resumeItem.title}</strong>
      </button>}
      <div className="list-head">
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger className="list-head-menu" aria-label="筛选节目">
            {CHANNELS.find(([key]) => key === channel)?.[1]}{filter !== 'all' ? ` · ${FILTERS.find(([key]) => key === filter)?.[1]}` : ''}
            <ChevronsUpDownIcon aria-hidden />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content className="app-menu" align="start" sideOffset={6}>
            <DropdownMenu.Label className="quiet-menu-label">频道</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={channel} onValueChange={v => choose(parseChannel(v), filter)}>
              {CHANNELS.map(([key,label]) => <DropdownMenu.RadioItem key={key} value={key} className="app-menu-item">
                {label}<DropdownMenu.ItemIndicator><CheckIcon /></DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
            <DropdownMenu.Separator className="quiet-menu-separator" />
            <DropdownMenu.Label className="quiet-menu-label">收听状态</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={filter} onValueChange={v => choose(channel, parseFilter(v))}>
              {FILTERS.map(([key,label]) => <DropdownMenu.RadioItem key={key} value={key} className="app-menu-item">
                {label}<DropdownMenu.ItemIndicator><CheckIcon /></DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
            {manifest.some(item => item.isCustom) && <>
              <DropdownMenu.Separator className="quiet-menu-separator" />
              <DropdownMenu.Item className="app-menu-item" onSelect={() => setManaging(v => !v)}>{managing ? '结束管理' : '管理导入节目'}</DropdownMenu.Item>
            </>}
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
        <span>{manifestReady ? `${list.length} 期` : ''}</span>
      </div>

      {manifestError ? (
        <div className="page-status">
          <p>{manifestError}</p>
          <button className="pill-button is-soft is-small" onClick={reloadManifest}>重新加载</button>
        </div>
      ) : !manifestReady ? (
        <div className="episode-list" aria-busy>
          {[0, 1, 2, 3, 4, 5].map(i => <div key={i} className="episode-row-skeleton"><i className="skeleton" /><i className="skeleton" /></div>)}
        </div>
      ) : list.length === 0 ? (
        <div className="page-status">
          <p>{q ? '没有匹配的节目' : channel === 'imported' ? '还没有导入的外部播客' : '没有符合条件的节目'}</p>
          {channel === 'imported' && (
            <button className="pill-button is-small" onClick={() => setImportOpen(true)}>
              站内搜索并导入播客
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="episode-list">
            {list.slice(0, limit).map(item => (
              <div key={item.slug} className={item.isCustom ? 'episode-row-wrap' : undefined}>
                <TalkCard
                  item={item}
                  learningHits={hits[item.slug]}
                  showSeries={channel === 'all' || channel === 'featured' || channel === 'imported'}
                  nowPlaying={player.slug === item.slug ? (player.playing ? 'playing' : 'paused') : undefined}
                />
                {item.isCustom && managing && (
                  <button
                    type="button"
                    className="episode-row-delete"
                    onClick={() => void deleteCustomEpisode(item.slug)}
                    aria-label={`删除导入的节目 ${item.title}`}
                    title="移除导入节目"
                  >
                    <Trash2Icon />
                  </button>
                )}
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

      {importOpen && (
        <PodcastImportSheet
          open
          onClose={() => setImportOpen(false)}
        />
      )}
    </div>
  )
}
