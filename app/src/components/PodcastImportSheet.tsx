import { useEffect, useRef, useState } from 'react'
import {
  CheckIcon,
  ChevronLeftIcon,
  HeadphonesIcon,
  Link2Icon,
  Loader2Icon,
  PlayIcon,
  SearchIcon,
  UploadIcon,
  VideoIcon,
} from 'lucide-react'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import Segmented from './Segmented'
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
import { fmtDuration } from '../lib/format'
import { navigate } from '../hooks/useHashRoute'

type Mode = 'search' | 'youtube' | 'link' | 'local'
const MODES: [Mode, string][] = [
  ['search', '播客搜索'],
  ['youtube', 'YouTube'],
  ['link', 'RSS链接'],
  ['local', '本地音频'],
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
 * 2) YouTube 视频链接导入（InnerTube + 自动提取英中双语字幕 + 内嵌同步精听）
 * 3) RSS / 苹果播客 / 音频直链导入（粘贴 YouTube 链接也会自动识别）
 * 4) 本地音频文件上传兜底
 */
export default function PodcastImportSheet({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const [mode, setMode] = useState<Mode>('search')
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [results, setResults] = useState<PodcastSearchResult[]>([])
  const [searchError, setSearchError] = useState<string | null>(null)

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
  const ytRequest = useRef<AbortController | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const searchRequest = useRef<AbortController | null>(null)
  const feedRequest = useRef<AbortController | null>(null)

  useEffect(() => () => {
    searchRequest.current?.abort()
    feedRequest.current?.abort()
    ytRequest.current?.abort()
  }, [open, mode])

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

  const runSearch = async (term: string) => {
    const clean = term.trim()
    if (!clean) return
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
      if (controller.signal.aborted) return
      setResults(list)
      if (!list.length) setSearchError('没有找到匹配的播客，可以尝试其他节目名')
    } catch (err) {
      if (!controller.signal.aborted) setSearchError(err instanceof Error ? err.message : '搜索失败，请稍后重试')
    } finally {
      if (searchRequest.current === controller) setSearching(false)
    }
  }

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
        const results = await searchYoutubeVideos(clean, controller.signal)
        if (!controller.signal.aborted) {
          setYtResults(results)
          if (!results.length) setYtError('没有找到视频，试试节目名、嘉宾名或英文标题')
        }
        return
      }
      const data = await fetchYoutubeVideo(clean, controller.signal)
      setYtPreview(data)
    } catch (err) {
      if (!controller.signal.aborted) setYtError(err instanceof Error ? err.message : 'YouTube 搜索或解析失败，请重试')
    } finally {
      if (ytRequest.current === controller) setLoadingYt(false)
    }
  }

  const importYoutubeSearchResult = async (result: YoutubeSearchResult) => {
    if (ytImportId) return
    setYtImportId(result.videoId)
    setYtError(null)
    try {
      const video = await fetchYoutubeVideo(result.url)
      const saved = await importYoutubeEpisode(video)
      onClose()
      navigate(`/talk/${encodeURIComponent(saved.slug)}`)
    } catch (error) {
      setYtError(error instanceof Error ? error.message : '导入失败，请重试')
    } finally { setYtImportId(null) }
  }

  const onConfirmYoutubeImport = async (openPlayer: boolean) => {
    if (!ytPreview) return
    setImportingYt(true)
    try {
      const saved = await importYoutubeEpisode(ytPreview)
      if (openPlayer) {
        onClose()
        navigate(`/talk/${encodeURIComponent(saved.slug)}`)
      }
    } catch (err) {
      setYtError(err instanceof Error ? err.message : '导入 YouTube 视频失败')
    } finally {
      setImportingYt(false)
    }
  }

  const openShowFeed = async (url: string) => {
    const clean = url.trim()
    if (!clean) return
    // 自动识别粘贴到 RSS 栏里的 YouTube 链接
    if (isYoutubeUrl(clean)) {
      setMode('youtube')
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
      if (controller.signal.aborted) return
      setActiveFeed(feed)
    } catch (err) {
      if (!controller.signal.aborted) setFeedError(err instanceof Error ? err.message : '无法读取该播客源，请重试')
    } finally {
      if (feedRequest.current === controller) setLoadingFeed(false)
    }
  }

  const onImportEpisode = async (ep: PodcastFeedEpisode, openPlayer: boolean) => {
    if (!activeFeed) return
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
        description: ep.description,
      })
      setImportedIds(prev => new Set(prev).add(ep.id))
      if (openPlayer) {
        onClose()
        navigate(`/talk/${encodeURIComponent(saved.slug)}`)
      }
    } catch (err) {
      setFeedError(err instanceof Error ? err.message : '导入失败，请重试')
    } finally {
      setImportingId(null)
    }
  }

  const onPickLocalAudio = async (files: FileList | null) => {
    if (!files || !files.length) return
    setLocalError(null)
    try {
      const saved = await importLocalAudioEpisode(files[0])
      onClose()
      navigate(`/talk/${encodeURIComponent(saved.slug)}`)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '本地音频导入失败')
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return (
    <Sheet open={open} onOpenChange={v => { if (!v) onClose() }}>
      <SheetContent side="bottom" className="app-sheet podcast-import-sheet">
        <div className="app-sheet-body no-scrollbar vertical-scroll">
          <div className="pod-sheet-head">
            <SheetTitle className="text-lg font-bold text-[var(--color-ink)]">导入播客与 YouTube</SheetTitle>
            <p className="text-xs text-[var(--color-sub)] mt-0.5">
              站内直搜全球播客、粘贴 YouTube 视频链接自动抓双语字幕，或导入任意 RSS / 本地音频
            </p>
          </div>

          <Segmented
            className="is-wide my-3"
            value={mode}
            options={MODES}
            label="导入方式"
            onChange={next => {
              setMode(next)
              setSearching(false)
              setLoadingFeed(false)
              setFeedError(null)
              setLocalError(null)
              setYtError(null)
              if (next !== 'search') setActiveFeed(null)
            }}
          />

          {/* 1. 站内搜索播客 */}
          {mode === 'search' && !activeFeed && (
            <div className="pod-section">
              <form
                className="pod-search-form"
                onSubmit={e => { e.preventDefault(); void runSearch(query) }}
              >
                <label className="ios-searchbar-field flex-1">
                  <SearchIcon className="ios-searchbar-icon" aria-hidden />
                  <input
                    type="search"
                    value={query}
                    onChange={e => changeQuery(e.target.value)}
                    placeholder="搜索英文或中文播客，如 TED、BBC、Huberman…"
                    aria-label="搜索播客节目"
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

              {results.length === 0 && !searching && (
                <div className="pod-quick-picks">
                  <p className="text-xs text-[var(--color-sub)] mb-2">热门英语播客快速搜索</p>
                  <div className="pod-quick-grid">
                    {QUICK_PICKS.map(name => (
                      <button
                        key={name}
                        type="button"
                        className="pod-quick-btn"
                        onClick={() => { void runSearch(name) }}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                </div>
              )}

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
                        <span className="pod-show-action">选单集</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 2. YouTube 视频链接导入（支持自动抓英中双语字幕 + 同步精听） */}
          {mode === 'youtube' && (
            <div className="pod-section">
              <form
                className="pod-link-form-stack"
                onSubmit={e => { e.preventDefault(); void runYoutubeFetch(ytUrl) }}
              >
                <label className="ios-searchbar-field w-full">
                  <VideoIcon className="ios-searchbar-icon text-[#FF0033]" aria-hidden />
                  <input
                    type="search"
                    value={ytUrl}
                    onChange={e => setYtUrl(e.target.value)}
                    placeholder="搜索视频、节目、嘉宾，也可粘贴链接"
                    aria-label="搜索 YouTube 视频"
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

              {ytError && <p className="pod-err mt-3">{ytError}</p>}

              {loadingYt && (
                <div className="pod-loading">
                  <Loader2Icon className="w-5 h-5 animate-spin text-[var(--primary)]" />
                  <span>{isYoutubeUrl(ytUrl) ? '正在获取视频信息与字幕…' : '正在搜索 YouTube 视频…'}</span>
                </div>
              )}

              {!loadingYt && ytResults.length > 0 && <div className="mt-4 flex flex-col gap-3">
                {ytResults.map(video => <div key={video.videoId} className="flex gap-3 items-center">
                  <img src={video.cover} alt="" className="w-24 aspect-video object-cover rounded-xl" loading="lazy" referrerPolicy="no-referrer" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold line-clamp-2">{video.title}</p>
                    <p className="text-xs text-[var(--color-sub)] mt-1">{video.author} · {fmtDuration(video.duration)}</p>
                  </div>
                  <button className="pill-button is-small shrink-0" disabled={ytImportId !== null} onClick={() => void importYoutubeSearchResult(video)} aria-label={`导入 ${video.title}`}>
                    {ytImportId === video.videoId ? <Loader2Icon className="w-4 h-4 animate-spin" /> : '导入'}
                  </button>
                </div>)}
              </div>}

              {ytPreview && !loadingYt && (
                <div className="pod-yt-preview">
                  <img
                    src={ytPreview.cover}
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
                      ? `已提取 ${ytPreview.sentences.length} 句${ytPreview.sentences.every(s => s.zh) ? '双语' : '英文'}字幕`
                      : '暂未获取到字幕，导入后可重试获取'}
                  </p>
                  <button
                    type="button"
                    className="pill-button is-wide mt-3"
                    disabled={importingYt}
                    onClick={() => void onConfirmYoutubeImport(true)}
                  >
                    <PlayIcon className="w-4 h-4" />
                    <span>{importingYt ? '正在导入…' : '导入并开始精听'}</span>
                  </button>
                </div>
              )}

              {!ytPreview && !loadingYt && !ytResults.length && (
                <div className="pod-quick-picks">
                  <p className="text-xs text-[var(--color-sub)] mb-2">精选英语演讲一键体验</p>
                  <div className="flex flex-col gap-2">
                    {YOUTUBE_SAMPLES.map(sample => (
                      <button
                        key={sample.url}
                        type="button"
                        className="pod-quick-btn"
                        onClick={() => { void runYoutubeFetch(sample.url) }}
                      >
                        {sample.label}
                      </button>
                    ))}
                  </div>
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
              {feedError && <p className="pod-err mt-3">{feedError}</p>}
              <p className="text-xs text-[var(--color-sub)] mt-3 leading-relaxed">
                支持苹果播客分享页（podcasts.apple.com）、YouTube 视频链接、各大平台 RSS 订阅地址以及直链音频；播放时自动走流式代理，避免跨域失败。
              </p>
            </div>
          )}

          {/* 3. 本地音频上传兜底 */}
          {mode === 'local' && (
            <div className="pod-section">
              <input
                ref={fileRef}
                type="file"
                accept="audio/*,.mp3,.m4a,.wav,.ogg"
                hidden
                onChange={e => { void onPickLocalAudio(e.target.files) }}
              />
              <button
                type="button"
                className="pod-local-drop"
                onClick={() => fileRef.current?.click()}
              >
                <UploadIcon className="w-7 h-7 text-[var(--primary)]" />
                <strong>选择本地播客音频文件</strong>
                <span>支持 MP3 / M4A / WAV，保存在本机并支持 AI 生成双语字幕</span>
              </button>
              {localError && <p className="pod-err mt-3">{localError}</p>}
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

              {feedError && <p className="pod-err mb-2">{feedError}</p>}

              <ul className="pod-ep-list">
                {activeFeed.episodes.map(ep => {
                  const busy = importingId === ep.id
                  const imported = importedIds.has(ep.id)
                  return (
                    <li key={ep.id} className="pod-ep-row">
                      <div className="min-w-0 flex-1">
                        <p className="pod-ep-title">{ep.title}</p>
                        <p className="pod-ep-meta">
                          <span>{ep.date}</span>
                          {ep.duration > 0 && <><span>·</span><span className="tabular-nums">{fmtDuration(ep.duration)}</span></>}
                        </p>
                      </div>
                      <div className="pod-ep-actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => { void onImportEpisode(ep, true) }}
                          className="pill-button is-small"
                        >
                          {busy ? <Loader2Icon className="w-3.5 h-3.5 animate-spin" /> : <PlayIcon className="w-3.5 h-3.5" />}
                          <span>{imported ? '去听' : '导入并听'}</span>
                        </button>
                        {!imported && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => { void onImportEpisode(ep, false) }}
                            className="row-button"
                            aria-label="仅导入到列表"
                          >
                            仅导入
                          </button>
                        )}
                        {imported && (
                          <span className="text-xs text-[var(--primary)] font-semibold flex items-center gap-0.5">
                            <CheckIcon className="w-3.5 h-3.5" />已导入
                          </span>
                        )}
                      </div>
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
