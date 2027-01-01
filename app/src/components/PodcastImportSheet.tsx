import { useEffect, useRef, useState } from 'react'
import {
  ChevronLeftIcon,
  HeadphonesIcon,
  Link2Icon,
  Loader2Icon,
  PlayIcon,
  SearchIcon,
  VideoIcon,
} from 'lucide-react'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import Segmented from './Segmented'
import ActionMenu, { MenuItem, MenuLabel, MenuCheckbox, MenuSeparator } from './ActionMenu'
import {
  fetchPodcastFeed,
  fetchYoutubeVideo,
  importLocalAudioEpisode,
  importRemoteEpisode,
  importYoutubeEpisode,
  isYoutubeUrl,
  searchPodcasts,
  searchYoutubeVideos,
} from '../lib/podcasts'
import type { PodcastFeedEpisode, PodcastFeedResult, PodcastSearchResult, YoutubeImportResult, YoutubeSearchResult } from '../lib/podcasts'
import type { Playlist } from '../lib/db'
import { fmtDuration } from '../lib/format'
import { navigate } from '../hooks/useHashRoute'

type Mode = 'search' | 'youtube' | 'link'
const MODES: [Mode, string][] = [
  ['search', '播客搜索'],
  ['youtube', 'YouTube'],
]

const QUICK_PICKS = [
  'BBC Learning English',
  'All Ears English',
  'TED Talks Daily',
  'The Daily',
  'Huberman Lab',
  'Freakonomics',
]

const YOUTUBE_SAMPLES = [
  { label: 'TED · Inside the mind of a master procrastinator', url: 'https://www.youtube.com/watch?v=arj7oStGLkU' },
  { label: 'TED · How great leaders inspire action', url: 'https://www.youtube.com/watch?v=qp0HIF3SfI4' },
  { label: 'Kurzgesagt · Optimistic Nihilism', url: 'https://www.youtube.com/watch?v=MBRqu0YOH14' },
]

function PodcastThumb({ src, title }: { src: string; title: string }) {
  const [failed, setFailed] = useState(false)
  if (src && !failed) {
    return (
      <img
        src={src}
        alt={title}
        referrerPolicy="no-referrer"
        loading="lazy"
        onError={() => setFailed(true)}
        className="pod-thumb-img"
      />
    )
  }
  return (
    <div className="pod-thumb-fallback" aria-hidden>
      <HeadphonesIcon className="w-5 h-5" />
    </div>
  )
}

/**
 * 站内播客发现、YouTube 视频导入与多通道一键导入面板：
 * 1) 播客站内直搜（Apple Podcasts 全球目录）→ 点节目看单集 → 一键导入并播放
 * 2) YouTube 搜索与链接导入（支持中止、防过期结果覆盖、关闭后不劫持跳转）
 * 3) RSS / 苹果播客 / 音频直链导入（自动透传官方 <podcast:transcript>）
 * 4) 本地音频文件上传兜底
 */
export default function PodcastImportSheet({
  open,
  onClose,
  playlists = [],
  defaultPlaylist,
  preferVideo = false,
  initialPublisherCandidate,
}: {
  open: boolean
  onClose: () => void
  playlists?: Playlist[]
  defaultPlaylist?: string
  preferVideo?: boolean
  initialPublisherCandidate?: Pick<YoutubeSearchResult, 'title' | 'author'>
}) {
  const [playlistId, setPlaylistId] = useState(defaultPlaylist ?? '')
  const [mode, setMode] = useState<Mode>(preferVideo ? 'youtube' : 'search')
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [results, setResults] = useState<PodcastSearchResult[]>([])
  const [searchError, setSearchError] = useState<string | null>(null)
  // A YouTube result is a search hint, not proof of a publisher or identical edit.
  const [publisherCandidate, setPublisherCandidate] = useState<Pick<YoutubeSearchResult, 'title' | 'author'> | null>(null)

  const [ytUrl, setYtUrl] = useState('')
  const [loadingYt, setLoadingYt] = useState(false)
  const [ytPreview, setYtPreview] = useState<YoutubeImportResult | null>(null)
  const [ytError, setYtError] = useState<string | null>(null)
  const [importingYt, setImportingYt] = useState(false)

  const [linkUrl, setLinkUrl] = useState('')
  const [loadingFeed, setLoadingFeed] = useState(false)
  const [activeFeed, setActiveFeed] = useState<PodcastFeedResult | null>(null)
  const [feedError, setFeedError] = useState<string | null>(null)

  const [importingId, setImportingId] = useState<string | null>(null)
  const [importedIds, setImportedIds] = useState<Set<string>>(() => new Set())
  const [ytResults, setYtResults] = useState<YoutubeSearchResult[]>([])
  const [ytImportId, setYtImportId] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [playOnImport, setPlayOnImport] = useState(true)
  const [importNote, setImportNote] = useState('')

  const fileRef = useRef<HTMLInputElement>(null)
  const searchRequest = useRef<AbortController | null>(null)
  const feedRequest = useRef<AbortController | null>(null)
  const ytRequest = useRef<AbortController | null>(null)
  const ytImportRequest = useRef<AbortController | null>(null)
  const episodeImportRequest = useRef<AbortController | null>(null)
  const isOpenRef = useRef(open)
  const composingRef = useRef(false)

  const abortAllInFlight = () => {
    searchRequest.current?.abort()
    feedRequest.current?.abort()
    ytRequest.current?.abort()
    ytImportRequest.current?.abort()
    episodeImportRequest.current?.abort()
    searchRequest.current = null
    feedRequest.current = null
    ytRequest.current = null
    ytImportRequest.current = null
    episodeImportRequest.current = null
  }

  useEffect(() => {
    isOpenRef.current = open
    if (!open) {
      abortAllInFlight()
      setSearching(false)
      setLoadingFeed(false)
      setLoadingYt(false)
      setYtImportId(null)
      setImportingYt(false)
      setImportingId(null)
      setPublisherCandidate(null)
    }
    return () => {
      isOpenRef.current = false
      abortAllInFlight()
    }
  }, [open])

  const changeMode = (next: Mode) => {
    abortAllInFlight()
    setMode(next)
    setSearching(false)
    setLoadingFeed(false)
    setLoadingYt(false)
    setYtImportId(null)
    setImportingYt(false)
    setImportingId(null)
    setFeedError(null)
    setLocalError(null)
    setYtError(null)
    setImportNote('')
    setActiveFeed(null)
    setPublisherCandidate(null)
  }

  const changeQuery = (value: string) => {
    searchRequest.current?.abort()
    feedRequest.current?.abort()
    setSearching(false)
    setLoadingFeed(false)
    setQuery(value)
    setResults([])
    setSearchError(null)
    setFeedError(null)
  }

  const changeYtUrl = (value: string) => {
    ytRequest.current?.abort()
    ytRequest.current = null
    setLoadingYt(false)
    setYtUrl(value)
    setYtResults([])
    setYtPreview(null)
    setYtError(null)
  }

  const runSearch = async (term: string, literal = false) => {
    const clean = term.trim()
    if (!clean) return
    if (!literal && /^https?:\/\//i.test(clean)) { setQuery(clean); await openShowFeed(clean); return }
    searchRequest.current?.abort()
    feedRequest.current?.abort()
    const controller = new AbortController()
    searchRequest.current = controller
    setQuery(clean)
    setActiveFeed(null)
    setResults([])
    setFeedError(null)
    setLoadingFeed(false)
    setSearching(true)
    setSearchError(null)
    try {
      const list = await searchPodcasts(clean, controller.signal)
      if (controller.signal.aborted || !isOpenRef.current) return
      setResults(list)
      if (!list.length) setSearchError('没有找到匹配的播客，可以尝试其他节目名')
    } catch (err) {
      if (!controller.signal.aborted && isOpenRef.current) {
        setSearchError(err instanceof Error ? err.message : '搜索失败，请稍后重试')
      }
    } finally {
      if (searchRequest.current === controller) setSearching(false)
    }
  }

  const findPublisherAudio = (candidate: Pick<YoutubeSearchResult, 'title' | 'author'>) => {
    // The directory searches shows, not exact episodes; using channel name is a starting point.
    // Treat untrusted titles/channel names as literal directory queries, never feed URLs.
    changeMode('search')
    setPublisherCandidate({ title: candidate.title, author: candidate.author })
    const term = (candidate.author.trim() || candidate.title.trim()).slice(0, 100)
    setQuery(term)
    setResults([])
    setSearchError(null)
    if (term) void runSearch(term, true)
  }

  // A player error can explicitly open this same directory sheet with a
  // search hint. The directory still never verifies or imports an exact match.
  useEffect(() => {
    if (open && initialPublisherCandidate) findPublisherAudio(initialPublisherCandidate)
  }, [open, initialPublisherCandidate])

  const runYoutubeFetch = async (raw: string) => {
    const clean = raw.trim()
    if (!clean) return
    setYtUrl(clean)
    setLoadingYt(true)
    setYtError(null)
    setYtPreview(null)
    setYtResults([])
    ytRequest.current?.abort()
    const controller = new AbortController()
    ytRequest.current = controller
    try {
      if (!isYoutubeUrl(clean)) {
        const list = await searchYoutubeVideos(clean, controller.signal)
        if (!controller.signal.aborted && isOpenRef.current) {
          setYtResults(list)
          if (!list.length) setYtError('没有找到视频，试试节目名、嘉宾名或英文标题')
        }
        return
      }
      const data = await fetchYoutubeVideo(clean, controller.signal)
      if (!controller.signal.aborted && isOpenRef.current) setYtPreview(data)
    } catch (err) {
      if (!controller.signal.aborted && isOpenRef.current) {
        setYtError(err instanceof Error ? err.message : 'YouTube 搜索或解析失败，请重试')
      }
    } finally {
      if (ytRequest.current === controller) setLoadingYt(false)
    }
  }

  const cancelYoutubeImport = () => {
    ytImportRequest.current?.abort()
    ytImportRequest.current = null
    setYtImportId(null)
  }

  const importYoutubeSearchResult = async (result: YoutubeSearchResult) => {
    if (ytImportId) return
    ytImportRequest.current?.abort()
    const controller = new AbortController()
    ytImportRequest.current = controller
    setYtImportId(result.videoId)
    setYtError(null)
    try {
      // The search result already has everything the iframe and library need.
      // Persist it first, then share one caption job with the player after navigation.
      const video = { ...result, sourceUrl: result.url, audioUrl: '', hasCaptions: false, sentences: [] }
      // Captions and translation are fetched by the background engine after import.
      const saved = await importYoutubeEpisode(video, playlistId)
      if (controller.signal.aborted || !isOpenRef.current) return
      setImportedIds(prev => new Set(prev).add(video.videoId))
      if (playOnImport) {
        onClose()
        navigate(`/talk/${encodeURIComponent(saved.slug)}`)
      } else {
        setImportNote(saved.sentences.length ? `已导入 ${saved.title}` : `已导入 ${saved.title}，字幕会在后台补齐`)
      }
    } catch (error) {
      if (!controller.signal.aborted && isOpenRef.current) {
        setYtError(error instanceof Error ? error.message : '导入失败，请重试')
      }
    } finally {
      if (ytImportRequest.current === controller) {
        ytImportRequest.current = null
        setYtImportId(null)
      }
    }
  }

  const onConfirmYoutubeImport = async (openPlayer: boolean) => {
    if (!ytPreview || importingYt) return
    ytImportRequest.current?.abort()
    const controller = new AbortController()
    ytImportRequest.current = controller
    setImportingYt(true)
    try {
      const saved = await importYoutubeEpisode(ytPreview, playlistId)
      if (controller.signal.aborted || !isOpenRef.current) return
      if (!openPlayer) setImportNote(`已导入 ${saved.title}`)
      if (openPlayer) {
        onClose()
        navigate(`/talk/${encodeURIComponent(saved.slug)}`)
      }
    } catch (err) {
      if (!controller.signal.aborted && isOpenRef.current) {
        setYtError(err instanceof Error ? err.message : '导入 YouTube 视频失败')
      }
    } finally {
      if (ytImportRequest.current === controller) {
        ytImportRequest.current = null
        setImportingYt(false)
      }
    }
  }

  const openShowFeed = async (url: string) => {
    const clean = url.trim()
    if (!clean) return
    // 自动识别粘贴到 RSS 栏里的 YouTube 链接
    if (isYoutubeUrl(clean)) {
      changeMode('youtube')
      void runYoutubeFetch(clean)
      return
    }
    feedRequest.current?.abort()
    const controller = new AbortController()
    feedRequest.current = controller
    setLoadingFeed(true)
    setFeedError(null)
    try {
      const feed = await fetchPodcastFeed(clean, controller.signal)
      if (controller.signal.aborted || !isOpenRef.current) return
      setActiveFeed(feed)
    } catch (err) {
      if (!controller.signal.aborted && isOpenRef.current) {
        setFeedError(err instanceof Error ? err.message : '无法读取该播客源，请重试')
      }
    } finally {
      if (feedRequest.current === controller) setLoadingFeed(false)
    }
  }

  const onImportEpisode = async (ep: PodcastFeedEpisode, openPlayer: boolean) => {
    if (!activeFeed || importingId) return
    episodeImportRequest.current?.abort()
    const controller = new AbortController()
    episodeImportRequest.current = controller
    setImportingId(ep.id)
    try {
      const saved = await importRemoteEpisode({
        title: ep.title,
        show: activeFeed.show.title,
        speaker: activeFeed.show.author || activeFeed.show.title,
        date: ep.date,
        duration: ep.duration,
        cover: ep.cover || activeFeed.show.artwork,
        audioUrl: ep.audioUrl,
        feedUrl: activeFeed.show.feedUrl,
        transcriptUrl: ep.transcriptUrl,
        description: ep.description,
      }, playlistId)
      if (controller.signal.aborted || !isOpenRef.current) return
      setImportedIds(prev => new Set(prev).add(ep.id))
      if (!openPlayer) setImportNote(`已导入 ${saved.title}`)
      if (openPlayer) {
        onClose()
        navigate(`/talk/${encodeURIComponent(saved.slug)}`)
      }
    } catch (err) {
      if (!controller.signal.aborted && isOpenRef.current) {
        setFeedError(err instanceof Error ? err.message : '导入失败，请重试')
      }
    } finally {
      if (episodeImportRequest.current === controller) {
        episodeImportRequest.current = null
        setImportingId(null)
      }
    }
  }

  const onPickLocalAudio = async (files: FileList | null) => {
    if (!files || !files.length) return
    setLocalError(null)
    try {
      const saved = await importLocalAudioEpisode(files[0], playlistId)
      if (!isOpenRef.current) return
      if (playOnImport) {
        onClose()
        navigate(`/talk/${encodeURIComponent(saved.slug)}`)
      } else {
        setImportNote(`已导入 ${saved.title}`)
      }
    } catch (err) {
      if (isOpenRef.current) setLocalError(err instanceof Error ? err.message : '本地音频导入失败')
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return (
    <Sheet open={open} onOpenChange={v => { if (!v) { abortAllInFlight(); onClose() } }}>
      <SheetContent side="bottom" className="app-sheet podcast-import-sheet">
        <div className="app-sheet-body no-scrollbar vertical-scroll">
          <div className="quiet-sheet-head">
            <SheetTitle className="text-lg font-bold">添加节目</SheetTitle>
            <ActionMenu label="添加方式与推荐">
              <MenuItem className="app-menu-item" onSelect={() => { fileRef.current?.click() }}>导入本地音频</MenuItem>
              <MenuItem className="app-menu-item" onSelect={() => changeMode('link')}>输入 RSS 或音频链接</MenuItem>
              <MenuCheckbox className="app-menu-item" checked={playOnImport} onCheckedChange={setPlayOnImport}>导入后播放 <span>{playOnImport ? '✓' : ''}</span></MenuCheckbox>
              <MenuSeparator className="quiet-menu-separator" />
              <MenuLabel className="quiet-menu-label">推荐节目</MenuLabel>
              {QUICK_PICKS.map(name => <MenuItem key={name} className="app-menu-item" onSelect={() => { changeMode('search'); void runSearch(name) }}>{name}</MenuItem>)}
              {YOUTUBE_SAMPLES.map(sample => <MenuItem key={sample.url} className="app-menu-item quiet-menu-wrap" onSelect={() => { changeMode('youtube'); void runYoutubeFetch(sample.url) }}>{sample.label}</MenuItem>)}
            </ActionMenu>
          </div>
          <input ref={fileRef} type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg" hidden onChange={e => { void onPickLocalAudio(e.target.files) }} />
          {(playlists.length > 0 || playlistId) && <label className="playlist-destination">
            加入听单
            <select value={playlistId} onChange={event => setPlaylistId(event.currentTarget.value)}
              disabled={!!ytImportId || importingYt || !!importingId}>
              <option value="">仅导入资料库</option>
              {playlistId && !playlists.some(list => list.id === playlistId) &&
                <option value={playlistId} disabled>听单已删除，请重选</option>}
              {playlists.map(list => <option key={list.id} value={list.id}>{list.title}</option>)}
            </select>
          </label>}
          {importNote && <p role="status" className="pod-import-note">{importNote}</p>}
          {localError && <p role="alert" className="pod-err">{localError}</p>}

          {mode === 'link' ? <button className="pod-back-btn" onClick={() => changeMode('search')}>返回搜索</button> : <Segmented
            className="is-wide my-3"
            value={mode}
            options={MODES}
            label="导入方式"
            onChange={changeMode}
          />}

          {mode === 'search' && publisherCandidate && (
            <div className="pod-import-note">
              <p className="text-sm font-medium break-words">查找发布方播客：{publisherCandidate.title}</p>
              {publisherCandidate.author && <p className="text-xs text-[var(--color-sub)] break-words">原视频频道：{publisherCandidate.author}</p>}
              <p className="text-xs text-[var(--color-sub)] mt-1">目录结果仅供查找，尚未确认是同一节目或同一音轨。请核对发布方和单集后再导入。音频独立保存字幕及播放进度；找不到时可以粘贴发布方提供的 RSS 或音频链接。</p>
              <button type="button" className="row-button" onClick={() => initialPublisherCandidate ? onClose() : changeMode('youtube')}>{initialPublisherCandidate ? '返回播放' : '返回原视频结果'}</button>
            </div>
          )}

          {/* 1. 站内搜索播客 */}
          {mode === 'search' && !activeFeed && (
            <div className="pod-section">
              <form
                className="pod-search-form"
                onSubmit={e => {
                  e.preventDefault()
                  if (composingRef.current) return
                  void runSearch(query)
                }}
              >
                <label className="ios-searchbar-field flex-1">
                  <SearchIcon className="ios-searchbar-icon" aria-hidden />
                  <input
                    type="search"
                    value={query}
                    onCompositionStart={() => { composingRef.current = true }}
                    onCompositionEnd={() => { composingRef.current = false }}
                    onChange={e => changeQuery(e.target.value)}
                    placeholder="搜播客，或粘贴链接"
                    aria-label="搜索播客节目"
                    onPaste={e => { const value = e.clipboardData.getData('text').trim(); if (/^https?:\/\//i.test(value)) { e.preventDefault(); void runSearch(value) } }}
                    enterKeyHint="search"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </label>
                <button type="submit" className="pill-button is-small" disabled={!query.trim()}>
                  {searching ? '搜索中' : '搜索'}
                </button>
              </form>

              {searchError && <p role="alert" className="pod-err">{searchError}</p>}
              {feedError && <p role="alert" className="pod-err">{feedError}</p>}

              {(searching || loadingFeed) && (
                <div className="pod-loading">
                  <Loader2Icon className="w-5 h-5 animate-spin text-[var(--primary)]" />
                  <span>{loadingFeed ? '正在读取节目单集列表…' : '正在搜索全球播客目录…'}</span>
                </div>
              )}

              {!searching && !loadingFeed && results.length > 0 && (
                <ul className="pod-show-list">
                  {results.map(show => (
                    <li key={show.id}>
                      <button
                        type="button"
                        className="pod-show-row"
                        onClick={() => { void openShowFeed(show.feedUrl || show.sourceUrl) }}
                      >
                        <PodcastThumb src={show.artwork} title={show.title} />
                        <div className="min-w-0 flex-1 text-left">
                          <p className="pod-show-title">{show.title}</p>
                          <p className="pod-show-sub">
                            <span>{show.author}</span>
                            {show.genre && <><span>·</span><span>{show.genre}</span></>}
                            {show.episodeCount > 0 && <><span>·</span><span className="tabular-nums">{show.episodeCount} 期</span></>}
                          </p>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 2. YouTube 视频搜索与导入 */}
          {mode === 'youtube' && (
            <div className="pod-section">
              <form
                className="pod-link-form-stack"
                onSubmit={e => {
                  e.preventDefault()
                  if (composingRef.current) return
                  void runYoutubeFetch(ytUrl)
                }}
              >
                <label className="ios-searchbar-field w-full">
                  <VideoIcon className="ios-searchbar-icon text-[#FF0033]" aria-hidden />
                  <input
                    type="search"
                    value={ytUrl}
                    onCompositionStart={() => { composingRef.current = true }}
                    onCompositionEnd={() => { composingRef.current = false }}
                    onChange={e => changeYtUrl(e.target.value)}
                    placeholder="搜索视频、节目、嘉宾，也可粘贴链接"
                    aria-label="搜索 YouTube 视频"
                    onPaste={e => { const value = e.clipboardData.getData('text').trim(); if (isYoutubeUrl(value)) { e.preventDefault(); void runYoutubeFetch(value) } }}
                    enterKeyHint="search"
                  />
                </label>
                <button
                  type="submit"
                  className="pill-button is-wide mt-3"
                  disabled={loadingYt || !ytUrl.trim()}
                >
                  {loadingYt ? '正在查找…' : '搜索或导入'}
                </button>
              </form>

              <button type="button" className="text-sm text-[var(--primary)] mt-3" onClick={async () => {
                try {
                  const value = await navigator.clipboard.readText()
                  const url = value.match(/https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\/[^\s]+/i)?.[0]
                  if (!url) { setYtError('剪贴板里没有 YouTube 链接，也可以直接搜索视频'); return }
                  void runYoutubeFetch(url)
                } catch { setYtError('暂时无法读取剪贴板，请在搜索框粘贴链接或输入关键词') }
              }}>读取剪贴板链接</button>

              {ytError && <p role="alert" className="pod-err mt-3">{ytError}</p>}

              {loadingYt && (
                <div className="pod-loading">
                  <Loader2Icon className="w-5 h-5 animate-spin text-[var(--primary)]" />
                  <span>{isYoutubeUrl(ytUrl) ? '正在获取视频信息与英文字幕…' : '正在搜索 YouTube 视频…'}</span>
                </div>
              )}

              {ytImportId && (
                <div role="status" className="pod-loading justify-between">
                  <span className="flex items-center gap-2">
                    <Loader2Icon className="w-4 h-4 animate-spin text-[var(--primary)]" />
                    正在加入资料库…
                  </span>
                  <button type="button" className="row-button" onClick={cancelYoutubeImport}>取消</button>
                </div>
              )}

              {!loadingYt && ytResults.length > 0 && <div className="mt-4 flex flex-col gap-3">
                {ytResults.map(video => <div key={video.videoId}>
                  <button type="button" className="quiet-result flex gap-3 items-center w-full" disabled={ytImportId !== null} onClick={() => void importYoutubeSearchResult(video)} aria-label={`导入 ${video.title}`}>
                    <img src={video.cover} alt="" className="w-24 aspect-video object-cover rounded-xl" loading="lazy" referrerPolicy="no-referrer" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold line-clamp-2">{video.title}</p>
                      <p className="text-xs text-[var(--color-sub)] mt-1">{video.author} · {fmtDuration(video.duration)}{importedIds.has(video.videoId) ? ' · 已导入' : ''}</p>
                    </div>
                    {ytImportId === video.videoId && <Loader2Icon className="spin" aria-hidden />}
                  </button>
                  <button type="button" className="row-button" disabled={ytImportId !== null} onClick={() => findPublisherAudio(video)} aria-label={`查找播客音频 ${video.title}`}>查找发布方播客音频</button>
                </div>)}
              </div>}

              {ytPreview && !loadingYt && (
                <div className="pod-yt-preview">
                  <img
                    src={ytPreview.cover || undefined}
                    alt={ytPreview.title}
                    referrerPolicy="no-referrer"
                    className="pod-yt-thumb"
                  />
                  <h3 className="pod-feed-title">{ytPreview.title}</h3>
                  <p className="pod-feed-author">
                    {ytPreview.author}
                    {ytPreview.duration > 0 && ` · ${fmtDuration(ytPreview.duration)}`}
                    {' · '}
                    {ytPreview.hasCaptions
                      ? `已提取 ${ytPreview.sentences.length} 句英文字幕（导入后自动生成中文）`
                      : '暂未获取到字幕，导入后可重试获取'}
                  </p>
                  <button
                    type="button"
                    className="pill-button is-wide mt-3"
                    disabled={importingYt}
                    onClick={() => void onConfirmYoutubeImport(playOnImport)}
                  >
                    <PlayIcon className="w-4 h-4" />
                    <span>{importingYt ? '正在导入…' : playOnImport ? '导入并开始精听' : '导入到列表'}</span>
                  </button>
                  <button type="button" className="row-button" disabled={importingYt} onClick={() => findPublisherAudio(ytPreview)}>查找发布方播客音频</button>
                </div>
              )}

            </div>
          )}

          {/* 3. 粘贴链接直导 */}
          {mode === 'link' && !activeFeed && (
            <div className="pod-section">
              <form
                className="pod-link-form-stack"
                onSubmit={e => { e.preventDefault(); void openShowFeed(linkUrl) }}
              >
                <label className="ios-searchbar-field w-full">
                  <Link2Icon className="ios-searchbar-icon" aria-hidden />
                  <input
                    type="url"
                    value={linkUrl}
                    onChange={e => setLinkUrl(e.target.value)}
                    placeholder="粘贴 RSS、Apple Podcasts、YouTube 或 .mp3 直链"
                    aria-label="播客或视频链接"
                  />
                </label>
                <button
                  type="submit"
                  className="pill-button is-wide mt-3"
                  disabled={loadingFeed || !linkUrl.trim()}
                >
                  {loadingFeed ? '正在解析链接…' : '解析并加载单集'}
                </button>
              </form>
              {feedError && <p role="alert" className="pod-err mt-3">{feedError}</p>}

            </div>
          )}

          {/* 选定节目后的单集导入列表 */}
          {activeFeed && (
            <div className="pod-feed-view">
              <button
                type="button"
                className="pod-back-btn"
                onClick={() => { setActiveFeed(null); setFeedError(null) }}
              >
                <ChevronLeftIcon className="w-4 h-4" />
                返回{mode === 'search' ? '搜索结果' : '重新粘贴链接'}
              </button>

              <div className="pod-feed-header">
                <PodcastThumb src={activeFeed.show.artwork} title={activeFeed.show.title} />
                <div className="min-w-0 flex-1">
                  <h3 className="pod-feed-title">{activeFeed.show.title}</h3>
                  <p className="pod-feed-author">{activeFeed.show.author}</p>
                  <p className="text-xs text-[var(--color-sub)] mt-0.5 tabular-nums">
                    共解析到最新 {activeFeed.episodes.length} 期可播放单集
                  </p>
                </div>
              </div>

              {feedError && <p role="alert" className="pod-err mb-2">{feedError}</p>}

              <ul className="pod-ep-list">
                {activeFeed.episodes.map(ep => {
                  const busy = importingId === ep.id
                  const imported = importedIds.has(ep.id)
                  return (
                    <li key={ep.id}>
                      <button type="button" className="pod-ep-row quiet-result" disabled={busy} onClick={() => { void onImportEpisode(ep, playOnImport) }} aria-label={`${imported ? '打开' : playOnImport ? '导入并听' : '仅导入'} ${ep.title}`}>
                        <div className="min-w-0 flex-1">
                          <p className="pod-ep-title">{ep.title}</p>
                          <p className="pod-ep-meta">
                            {ep.date}
                            {ep.duration > 0 ? ` · ${fmtDuration(ep.duration)}` : ''}
                            {ep.transcriptUrl ? ' · 官方文稿' : ''}
                            {imported ? ' · 已导入' : ''}
                          </p>
                        </div>
                        {busy && <Loader2Icon className="spin" aria-hidden />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
