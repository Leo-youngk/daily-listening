import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import type { AudioQuality, ManifestItem, TalkData } from '../lib/types'
import { isFinished, loadProgress, loadSettings, recordListen, saveProgress, saveSettings } from '../lib/storage'
import { fetchJson } from '../lib/http'
import { sentenceAt as findSentence } from '../lib/timeline'
import { cacheTalkForReplay, offlineSourceForTalk, prepareOfflineSource, setAudioCachePlayback } from '../lib/offline'
import { db, EPISODES_EVENT } from '../lib/db'
import { PodcastPlaybackHealth, directPodcastAudioUrl, freshPodcastAudioUrl, isPodcastAudioProxy } from '../lib/podcast-playback-health'
import { customEpisodeToManifestItem, listCustomEpisodes, loadCustomEpisodeTalk } from '../lib/podcasts'

export type LoopMode = 0 | 1 | 3 | 999

export interface YoutubeBridge {
  videoId: string
  play: () => void
  pause: () => void
  seekTo: (time: number) => void
  setRate: (rate: number) => void
  getTime: () => number
  getDuration: () => number
}

interface PlayerState {
  manifest: ManifestItem[]
  manifestReady: boolean
  manifestError: string | null
  reloadManifest: () => void
  slug: string | null
  talk: TalkData | null
  loading: boolean
  playing: boolean
  buffering: boolean
  error: string | null
  notice: string | null
  rate: number
  loop: LoopMode
  quality: AudioQuality
  playTalk: (slug: string, at?: number) => void
  retry: () => void
  toggle: () => void
  pause: () => void
  seek: (time: number) => void
  skip: (delta: number) => void
  stepSentence: (direction: 1 | -1) => void
  setRate: (rate: number) => void
  cycleLoop: () => void
  setLoop: (mode: LoopMode) => void
  setQuality: (quality: AudioQuality) => void
  sentenceAt: (time: number) => number
  subtitleOffset: number
  setSubtitleOffset: (seconds: number) => void
  /** 已扣掉字幕偏移的播放位置，供词级高亮的 rAF 循环逐帧读取（不走 React state） */
  getSubtitleTime: () => number
  /** 刷新当前正在播放的导入播客（如 AI 生成双语字幕完成后） */
  refreshTalk: (target?: string) => Promise<void>
  /** YouTube 内嵌视频桥接注册（供 Player.tsx 挂载 YouTubeEmbed 时调用） */
  youtubeVideoMode: boolean
  setYoutubeVideoMode: (enabled: boolean) => void
  youtubeBridgeReady: boolean
  youtubeRetry: number
  registerYoutubeBridge: (bridge: YoutubeBridge | null, videoId?: string) => void
  onYoutubeState: (state: {
    videoId?: string
    playing?: boolean
    buffering?: boolean
    time?: number
    duration?: number
    ended?: boolean
    autoplayBlocked?: boolean
    visibilityBlocked?: boolean
    error?: string | null
  }) => void
}

interface PlayerClockState {
  time: number
  duration: number
  currentIdx: number
}

interface PlayerPositionState {
  currentIdx: number
  finished: boolean
}

interface PlayerActions {
  playTalk: (slug: string, at?: number) => void
  flushProgress: () => boolean
}

interface CatalogState {
  manifest: ManifestItem[]
  canPruneEpisodes: boolean
  manifestReady: boolean
  manifestError: string | null
  reloadManifest: () => void
}

const PlayerContext = createContext<PlayerState | null>(null)
const PlayerClockContext = createContext<PlayerClockState | null>(null)
const PlayerPositionContext = createContext<PlayerPositionState | null>(null)
const PlayerActionsContext = createContext<PlayerActions | null>(null)
const CatalogContext = createContext<CatalogState | null>(null)

export function usePlayer() {
  const value = useContext(PlayerContext)
  if (!value) throw new Error('usePlayer outside provider')
  return value
}

export function usePlayerClock() {
  const value = useContext(PlayerClockContext)
  if (!value) throw new Error('usePlayerClock outside provider')
  return value
}

/** 文稿只订阅换句和结束状态，进度时钟留给进度条，不让整页每 100ms 重渲染。 */
export function usePlayerPosition() {
  const value = useContext(PlayerPositionContext)
  if (!value) throw new Error('usePlayerPosition outside provider')
  return value
}

export function usePlayerActions() {
  const value = useContext(PlayerActionsContext)
  if (!value) throw new Error('usePlayerActions outside provider')
  return value
}

export function useCatalog() {
  const value = useContext(CatalogContext)
  if (!value) throw new Error('useCatalog outside provider')
  return value
}

function audioErrorMessage(audio: HTMLAudioElement): string {
  switch (audio.error?.code) {
    case 1: // MEDIA_ERR_ABORTED
      return '音频加载已中止，请重试'
    case 2: // MEDIA_ERR_NETWORK
      return '音频网络请求失败，请检查网络后重试'
    case 3: // MEDIA_ERR_DECODE
      return '音频解码失败，请切换音质或重试'
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return '当前音频不可用，请切换音质或重试'
    default:
      return '音频加载失败，请重试'
  }
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [audio] = useState(() => {
    const element = new Audio()
    element.crossOrigin = 'anonymous'
    element.preload = 'metadata'
    return element
  })
  const [builtinManifest, setBuiltinManifest] = useState<ManifestItem[]>([])
  const [customManifest, setCustomManifest] = useState<ManifestItem[]>([])
  const [customManifestReady, setCustomManifestReady] = useState(false)
  const [manifestReady, setManifestReady] = useState(false)
  const [manifestError, setManifestError] = useState<string | null>(null)
  const [manifestReload, setManifestReload] = useState(0)
  const [slug, setSlug] = useState<string | null>(null)
  const [talk, setTalk] = useState<TalkData | null>(null)
  const [loading, setLoading] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [clock, setClock] = useState<PlayerClockState>({ time: 0, duration: 0, currentIdx: -1 })
  const [rate, setRateState] = useState(() => loadSettings().rate)
  const [loop, setLoopState] = useState<LoopMode>(0)
  const [quality, setQualityState] = useState<AudioQuality>(() => loadSettings().audioQuality)
  const [subtitleOffset, setSubtitleOffsetState] = useState(() => loadSettings().subtitleOffset)
  const offsetRef = useRef(subtitleOffset)

  const talkRef = useRef<TalkData | null>(null)
  const slugRef = useRef<string | null>(null)
  const loopRef = useRef<LoopMode>(0)
  const loopLeftRef = useRef(0)
  const loopSentenceRef = useRef(-1)
  const pendingSeekRef = useRef<number | null>(null)
  const requestRef = useRef<{ id: number; controller: AbortController } | null>(null)
  const listenPositionRef = useRef<number | null>(null)
  const listenPendingRef = useRef(0)
  const youtubeModeRef = useRef(false)
  const ytBridgeRef = useRef<YoutubeBridge | null>(null)
  const ytVideoIdRef = useRef<string | null>(null)
  const ytPendingPlayRef = useRef<string | null>(null)
  const ytPlayingRef = useRef(false)
  const ytLastTimeRef = useRef(0)
  const ytLastDurationRef = useRef(0)
  const ytAudioRetriedRef = useRef<string | null>(null)
  const ytAudioFreshNonceRef = useRef(0)
  const podcastHealthRef = useRef(new PodcastPlaybackHealth())
  const podcastFreshNonceRef = useRef(0)
  const directPodcastSourceRef = useRef<string | null>(null)
  const audioAttemptRef = useRef(0)
  const [youtubeVideoMode, setYoutubeVideoModeState] = useState(false)
  const [youtubeBridgeReady, setYoutubeBridgeReady] = useState(false)
  const [youtubeRetry, setYoutubeRetry] = useState(0)

  // An iframe can become ready before the route commits the selected episode.
  // Store the candidate, but never send commands to another video's bridge.
  const activeYoutubeBridge = useCallback(() => {
    const bridge = ytBridgeRef.current
    return bridge && bridge.videoId === ytVideoIdRef.current ? bridge : null
  }, [])

  const consumeYoutubePlay = useCallback(() => {
    const bridge = activeYoutubeBridge()
    if (!bridge || ytPendingPlayRef.current !== bridge.videoId) return
    ytPendingPlayRef.current = null // consume once, never retry automatically
    setNotice(null)
    bridge.play()
  }, [activeYoutubeBridge])

  const requestYoutubePlay = useCallback(() => {
    const videoId = ytVideoIdRef.current
    if (!videoId) return
    ytPendingPlayRef.current = videoId
    if (!activeYoutubeBridge()) setNotice('正在连接 YouTube 播放器，就绪后尝试播放')
    consumeYoutubePlay()
  }, [activeYoutubeBridge, consumeYoutubePlay])

  // A not-yet-mounted YouTube player must not carry a pending play request
  // through backgrounding. Returning to the page needs a new user action.
  useEffect(() => {
    const cancelPending = () => {
      if (document.visibilityState === 'hidden' && youtubeModeRef.current) {
        ytPendingPlayRef.current = null
        setNotice(null)
      }
    }
    document.addEventListener('visibilitychange', cancelPending)
    return () => document.removeEventListener('visibilitychange', cancelPending)
  }, [])

  const reloadManifest = useCallback(() => setManifestReload(value => value + 1), [])

  // 1) 加载本地导入的播客，并监听变更实时刷新
  useEffect(() => {
    let alive = true
    const loadCustom = () => {
      listCustomEpisodes()
        .then(eps => {
          if (!alive) return
          setCustomManifest(eps.map(customEpisodeToManifestItem))
          setCustomManifestReady(true)
        })
        .catch(() => { /* ignore */ })
    }
    loadCustom()
    window.addEventListener(EPISODES_EVENT, loadCustom)
    return () => {
      alive = false
      window.removeEventListener(EPISODES_EVENT, loadCustom)
    }
  }, [])

  // 2) SWR 模式加载内置节目清单：优先秒出 IndexedDB 缓存，后台静默刷新
  useEffect(() => {
    const controller = new AbortController()
    let hydratedFromCache = false
    setManifestError(null)

    if (typeof indexedDB !== 'undefined') {
      void db.aiCache.get('manifest:v1').then(cached => {
        if (controller.signal.aborted || !cached?.value) return
        const parsed = cached.value as ManifestItem[]
        if (Array.isArray(parsed) && parsed.length > 0) {
          hydratedFromCache = true
          setBuiltinManifest(parsed)
          setManifestReady(true)
        }
      }).catch(() => { /* ignore */ })
    }

    fetchJson<ManifestItem[]>('/data/manifest.json', {
      signal: controller.signal,
      timeoutMs: 15_000,
      retries: 2,
    })
      .then(data => {
        if (!Array.isArray(data) || data.length === 0) throw new Error('语料清单为空')
        setBuiltinManifest(data)
        setManifestError(null)
        if (typeof indexedDB !== 'undefined') {
          void db.aiCache.put({
            key: 'manifest:v1',
            value: data,
            expiresAt: Date.now() + 7 * 86400_000,
          }).catch(() => { /* ignore */ })
        }
      })
      .catch(fetchError => {
        if (controller.signal.aborted) return
        if (!hydratedFromCache) {
          setBuiltinManifest([])
          setManifestError(fetchError instanceof Error ? fetchError.message : '语料清单加载失败')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setManifestReady(true)
      })
    return () => controller.abort()
  }, [manifestReload])

  const manifest = useMemo(
    () => (customManifest.length ? [...customManifest, ...builtinManifest] : builtinManifest),
    [customManifest, builtinManifest],
  )

  const manifestBySlug = useMemo(
    () => new Map(manifest.map(item => [item.slug, item])),
    [manifest],
  )

  const sentenceAt = useCallback(
    (time: number) => {
      const talk = talkRef.current
      return findSentence(talk?.sentences, time, !!(talk?.transcriptPartial && !talk.timestampsUnaligned))
    },
    [],
  )

  const getCurrentPlaybackTime = useCallback(() => {
    if (youtubeModeRef.current) {
      const bridge = activeYoutubeBridge()
      if (bridge) {
        const t = bridge.getTime()
        if (Number.isFinite(t) && t >= 0) ytLastTimeRef.current = t
      }
      return ytLastTimeRef.current
    }
    return Number.isFinite(audio.currentTime) ? audio.currentTime : 0
  }, [activeYoutubeBridge, audio])

  const getCurrentPlaybackDuration = useCallback(() => {
    if (youtubeModeRef.current) {
      const bridge = activeYoutubeBridge()
      if (bridge) {
        const d = bridge.getDuration()
        if (Number.isFinite(d) && d > 0) ytLastDurationRef.current = d
      }
      return ytLastDurationRef.current || talkRef.current?.duration || 0
    }
    return Number.isFinite(audio.duration) ? audio.duration : (talkRef.current?.duration || 0)
  }, [activeYoutubeBridge, audio])

  const getSubtitleTime = useCallback(
    () => getCurrentPlaybackTime() - offsetRef.current,
    [getCurrentPlaybackTime],
  )

  const updateClock = useCallback(() => {
    const time = getCurrentPlaybackTime()
    const duration = getCurrentPlaybackDuration()
    setClock(previous => {
      const currentIdx = sentenceAt(time - offsetRef.current)
      if (
        Math.abs(previous.time - time) < 0.02
        && Math.abs(previous.duration - duration) < 0.02
        && previous.currentIdx === currentIdx
      ) return previous
      return { time, duration, currentIdx }
    })
  }, [getCurrentPlaybackDuration, getCurrentPlaybackTime, sentenceAt])

  const handlePlayFailure = useCallback((playError: unknown) => {
    setBuffering(false)
    setPlaying(false)
    if (playError instanceof DOMException && playError.name === 'NotAllowedError') {
      setError('浏览器阻止了自动播放，请点一次播放按钮')
      return
    }
    setError(playError instanceof Error ? `音频无法播放：${playError.message}` : '音频无法播放，请重试')
  }, [])

  const startPlayback = useCallback(() => {
    if (youtubeModeRef.current) return
    setError(null)
    setBuffering(true)
    const attempt = ++audioAttemptRef.current
    const source = audio.getAttribute?.('src') || audio.src
    if (isPodcastAudioProxy(source, window.location.origin) || source === directPodcastSourceRef.current) {
      podcastHealthRef.current.start(performance.now(), audio.currentTime)
    }
    void audio.play().catch(playError => {
      if (attempt !== audioAttemptRef.current || source !== (audio.getAttribute?.('src') || audio.src)) return
      if (playError instanceof DOMException && playError.name === 'NotAllowedError') podcastHealthRef.current.cancel()
      handlePlayFailure(playError)
    })
  }, [audio, handlePlayFailure])

  /** 只累计真实播放推进，跳转和缓冲造成的大时间差不会算进学习时长。 */
  const sampleListenProgress = useCallback((allowPaused = false) => {
    const current = getCurrentPlaybackTime()
    const previous = listenPositionRef.current
    const activePlayback = youtubeModeRef.current
      ? (allowPaused || ytPlayingRef.current)
      : ((allowPaused || !audio.paused) && audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA)
    if (previous !== null && activePlayback) {
      const delta = current - previous
      // timeupdate 在正常播放时频率较高；超过 2.5 秒视为缓冲或用户 seek。
      if (delta >= 0 && delta <= 2.5) listenPendingRef.current += delta
    }
    listenPositionRef.current = current
  }, [audio, getCurrentPlaybackTime])

  const flushListenProgress = useCallback(() => {
    const activeSlug = slugRef.current
    sampleListenProgress(true)
    const wholeSeconds = Math.floor(listenPendingRef.current)
    if (wholeSeconds > 0) {
      recordListen(wholeSeconds)
      listenPendingRef.current -= wholeSeconds
    }
    if (!activeSlug) return true
    const curTime = getCurrentPlaybackTime()
    const curDur = getCurrentPlaybackDuration()
    return saveProgress(activeSlug, curTime, curDur)
  }, [getCurrentPlaybackDuration, getCurrentPlaybackTime, sampleListenProgress])

  const updateCachePolicy = useCallback(() => {
    let ahead = 0
    for (let i = 0; i < audio.buffered.length; i++) {
      if (audio.buffered.start(i) <= audio.currentTime && audio.buffered.end(i) > audio.currentTime) {
        ahead = audio.buffered.end(i) - audio.currentTime
        break
      }
    }
    const remaining = Number.isFinite(audio.duration) ? Math.max(0, audio.duration - audio.currentTime) : Infinity
    // WebKit 播放长 MP3 时即使已有大段 buffered，也可能一直报告 CURRENT_DATA。
    // 用实际的连续缓冲余量判断，不等它升到 FUTURE_DATA；seek / waiting 仍优先让带宽。
    const safe = audio.paused || audio.ended || (
      !audio.seeking && audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && ahead >= Math.min(20, remaining)
    )
    setAudioCachePlayback(slugRef.current, safe)
  }, [audio])

  /** 重新加载一集（换集、出错重试、换音质时用）：停掉当前音频，从头拉音频和字幕 */
  const loadTalk = useCallback((target: string, at?: number, autoplay = true, options?: { forceYoutubeVideo?: boolean; freshAudio?: boolean }) => {
    const meta = manifestBySlug.get(target)
    if (!meta) {
      setError('未找到这一集，请返回节目列表重试')
      return
    }
    const source = meta.audioUrls?.[quality]
    if (!source) {
      setError(`这一集缺少${quality === 'high' ? '高' : '标准'}音质地址`)
      return
    }

    requestRef.current?.controller.abort()
    const request = {
      id: (requestRef.current?.id ?? 0) + 1,
      controller: new AbortController(),
    }
    requestRef.current = request

    const saved = loadProgress()[target]
    const knownDuration = meta.duration || saved?.duration || 0
    const requestedAt = at !== undefined && Number.isFinite(at) ? at : undefined
    const startAt = requestedAt ?? (
      saved && saved.pos > 3 && saved.pos < knownDuration - 10 ? saved.pos : 0
    )

    // 先结算并暂停上一篇，避免 pause 事件或异步桥接事件把旧进度串写到新 slug。
    flushListenProgress()
    if (youtubeModeRef.current) activeYoutubeBridge()?.pause()
    podcastHealthRef.current.reset()
    directPodcastSourceRef.current = null
    audioAttemptRef.current++
    audio.pause()
    audio.crossOrigin = 'anonymous'
    listenPositionRef.current = null
    listenPendingRef.current = 0

    slugRef.current = target
    talkRef.current = null
    ytAudioRetriedRef.current = null
    setSlug(target)
    setTalk(null)
    setLoading(true)
    setError(null)
    setNotice(null)
    setLoopState(0)
    loopRef.current = 0
    loopSentenceRef.current = -1
    pendingSeekRef.current = startAt
    ytLastTimeRef.current = startAt
    ytLastDurationRef.current = meta.duration || 0
    setClock({ time: startAt, duration: meta.duration || 0, currentIdx: -1 })

    const isYoutube = source.startsWith('youtube://') || Boolean(options?.forceYoutubeVideo && meta.youtubeId)
    youtubeModeRef.current = isYoutube
    setYoutubeVideoModeState(isYoutube)
    ytVideoIdRef.current = isYoutube
      ? (source.startsWith('youtube://') ? source.slice('youtube://'.length) : (meta.youtubeId ?? null))
      : null
    ytPendingPlayRef.current = null
    setYoutubeBridgeReady(Boolean(activeYoutubeBridge()))
    ytPlayingRef.current = false
    setPlaying(false)
    setBuffering(false)

    if (isYoutube) {
      audio.removeAttribute('src')
      audio.load()
      const bridge = activeYoutubeBridge()
      if (bridge) {
        bridge.setRate(rate)
        if (startAt > 0) {
          bridge.seekTo(startAt)
          pendingSeekRef.current = null
        }
      }
      if (autoplay) requestYoutubePlay()
    } else {
      audio.playbackRate = rate
      // 保持原生 URL，由 SW 直接读取本地片段；不把整集装进界面内存。
      const isYoutubeAudio = source.startsWith('/api/youtube/audio')
      const isBlobOrProxy = source.startsWith('blob:') || source.startsWith('/api/podcasts/audio-proxy') || isYoutubeAudio
      const resolvedOffline = (source.startsWith('blob:') || options?.freshAudio)
        ? null
        : offlineSourceForTalk(target, source, quality)
      const audioSrc = resolvedOffline?.source ?? (
        isYoutubeAudio && options?.freshAudio
          ? `${source}&fresh=1&r=${++ytAudioFreshNonceRef.current}`
          : options?.freshAudio && isPodcastAudioProxy(source, window.location.origin)
            ? freshPodcastAudioUrl(source, window.location.origin, ++podcastFreshNonceRef.current)
            : source
      )
      audio.src = audioSrc
      if (resolvedOffline && resolvedOffline.quality !== quality) {
        setNotice(`未找到${quality === 'high' ? '高' : '标准'}音质的离线文件，已使用${resolvedOffline.quality === 'high' ? '高' : '标准'}音质`)
      }
      // 预挂时不播：preload=metadata 只让浏览器先拉索引和开头，点播放时几乎立刻出声
      if (autoplay) startPlayback()
      if (!isBlobOrProxy) {
        cacheTalkForReplay(target, quality, source)
        if (!autoplay) updateCachePolicy()
        // 首次安装尚未被 SW 接管时，只为当前集准备 blob 兼容地址。
        void prepareOfflineSource(target).then(() => {
          if (navigator.serviceWorker?.controller || requestRef.current?.id !== request.id) return
          const local = offlineSourceForTalk(target, source, quality)
          if (!local || local.source === audio.src) return
          const resume = !audio.paused
          pendingSeekRef.current = pendingSeekRef.current ?? audio.currentTime
          audio.src = local.source
          if (resume) startPlayback()
        }).catch(() => { /* 准备失败不影响在线播放 */ })
      }
    }

    if (meta.isCustom) {
      // The playlist metadata is sufficient for audio controls while IndexedDB/subtitles load.
      const placeholder: TalkData = { ...meta, sentences: [], keywords: [], lemmas: {} }
      talkRef.current = placeholder
      setTalk(placeholder)
      loadCustomEpisodeTalk(target)
        .then(data => {
          if (requestRef.current?.id !== request.id) return
          if (!data) throw new Error('未找到本地导入的播客记录')
          talkRef.current = data
          setTalk(data)
          updateClock()
        })
        .catch(() => {
          if (requestRef.current?.id !== request.id) return
          setNotice('字幕资料暂时无法读取，音频仍可播放')
        })
        .finally(() => {
          if (requestRef.current?.id === request.id) setLoading(false)
        })
      return
    }

    fetchJson<TalkData>(`/data/${encodeURIComponent(target)}.json`, {
      signal: request.controller.signal,
      timeoutMs: 15_000,
      retries: 2,
    })
      .then(data => {
        if (requestRef.current?.id !== request.id) return
        if (!Array.isArray(data.sentences) || data.sentences.length === 0) {
          throw new Error('字幕内容为空')
        }
        talkRef.current = data
        setTalk(data)
        updateClock()
      })
      .catch(fetchError => {
        if (request.controller.signal.aborted || requestRef.current?.id !== request.id) return
        talkRef.current = null
        setTalk(null)
        setError(fetchError instanceof Error ? `字幕加载失败：${fetchError.message}` : '字幕加载失败，请重试')
      })
      .finally(() => {
        if (requestRef.current?.id === request.id) setLoading(false)
      })
  }, [activeYoutubeBridge, audio, flushListenProgress, manifestBySlug, quality, rate, requestYoutubePlay, startPlayback, updateClock, updateCachePolicy])

  const refreshTalk = useCallback(async (target?: string) => {
    const activeSlug = target || slugRef.current
    if (!activeSlug) return
    const meta = manifestBySlug.get(activeSlug)
    if (!meta?.isCustom && !talkRef.current?.isCustom) return
    const updated = await loadCustomEpisodeTalk(activeSlug)
    if (updated && slugRef.current === activeSlug) {
      talkRef.current = updated
      setTalk(updated)
      updateClock()
    }
  }, [manifestBySlug, updateClock])

  const registerYoutubeBridge = useCallback((bridge: YoutubeBridge | null, mountedVideoId?: string) => {
    if (!bridge) {
      // Late cleanup from the previous route may not unregister a new bridge.
      if (mountedVideoId && ytBridgeRef.current?.videoId !== mountedVideoId) return
      const wasActive = Boolean(activeYoutubeBridge())
      if (wasActive) flushListenProgress()
      ytBridgeRef.current = null
      if (wasActive) {
        ytPlayingRef.current = false
        setYoutubeBridgeReady(false)
        setPlaying(false)
        setBuffering(false)
      }
      return
    }
    if (activeYoutubeBridge() && bridge.videoId !== ytVideoIdRef.current) return
    ytBridgeRef.current = bridge
    if (!youtubeModeRef.current || bridge.videoId !== ytVideoIdRef.current) return
    setYoutubeBridgeReady(true)
    bridge.setRate(rate)
    const resumeTime = pendingSeekRef.current ?? (ytLastTimeRef.current > 0 ? ytLastTimeRef.current : null)
    if (resumeTime !== null && resumeTime > 0) bridge.seekTo(resumeTime)
    pendingSeekRef.current = null
    updateClock()
    consumeYoutubePlay()
  }, [activeYoutubeBridge, consumeYoutubePlay, flushListenProgress, rate, updateClock])

  const onYoutubeState = useCallback((state: {
    videoId?: string
    playing?: boolean
    buffering?: boolean
    time?: number
    duration?: number
    ended?: boolean
    autoplayBlocked?: boolean
    visibilityBlocked?: boolean
    error?: string | null
  }) => {
    if (!youtubeModeRef.current) return
    if (!state.videoId || state.videoId !== ytVideoIdRef.current) return
    if (state.error || state.autoplayBlocked || state.visibilityBlocked) {
      ytPendingPlayRef.current = null
      setNotice(state.autoplayBlocked ? '浏览器阻止了自动播放，请直接点按视频中的播放按钮' : state.visibilityBlocked ? '请返回视频并点按播放' : null)
    }
    if (state.playing) setNotice(null)
    if (typeof state.time === 'number' && Number.isFinite(state.time) && state.time >= 0) {
      ytLastTimeRef.current = state.time
    }
    if (typeof state.duration === 'number' && Number.isFinite(state.duration) && state.duration > 0) {
      ytLastDurationRef.current = state.duration
    }
    if (state.error !== undefined) setError(state.error)
    if (state.ended) {
      ytPlayingRef.current = false
      setPlaying(false)
      setBuffering(false)
      flushListenProgress()
    } else if (state.buffering) {
      setBuffering(true)
    } else if (state.playing !== undefined) {
      setBuffering(false)
      if (state.playing !== ytPlayingRef.current) {
        ytPlayingRef.current = state.playing
        setPlaying(state.playing)
        if (state.playing) {
          listenPositionRef.current = ytLastTimeRef.current
        } else {
          flushListenProgress()
        }
      }
    }
    if (state.time !== undefined || state.duration !== undefined) {
      if (ytPlayingRef.current) sampleListenProgress()
      updateClock()
    }
  }, [flushListenProgress, sampleListenProgress, updateClock])

  useEffect(() => {
    const applyPendingSeek = () => {
      if (pendingSeekRef.current !== null) {
        audio.currentTime = Math.max(0, Math.min(pendingSeekRef.current, audio.duration || pendingSeekRef.current))
        pendingSeekRef.current = null
      }
    }
    const onMetadata = () => {
      applyPendingSeek()
      updateClock()
    }
    const onPlay = () => {
      if (youtubeModeRef.current) return
      listenPositionRef.current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
      setPlaying(true)
      setError(null)
      setNotice(prev => prev === '正在重新获取 YouTube 音频流…' || prev === '正在重新连接播客音频…' || prev === '代理连接失败，正在尝试节目源直连…' ? null : prev)
      updateCachePolicy()
    }
    const onPlaying = () => {
      if (youtubeModeRef.current) return
      setBuffering(false)
      setNotice(prev => prev === '正在重新获取 YouTube 音频流…' || prev === '正在重新连接播客音频…' || prev === '代理连接失败，正在尝试节目源直连…' ? null : prev)
      updateCachePolicy()
    }
    const onPause = () => {
      if (youtubeModeRef.current) return
      if (audio.paused && !audio.error && audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) podcastHealthRef.current.cancel()
      flushListenProgress()
      setPlaying(false)
      setBuffering(false)
      updateClock()
      updateCachePolicy()
    }
    const onWaiting = () => {
      if (youtubeModeRef.current) return
      sampleListenProgress(true)
      setBuffering(true)
      setAudioCachePlayback(slugRef.current, false, true)
    }
    const onCanPlay = () => {
      if (youtubeModeRef.current) return
      listenPositionRef.current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
      setBuffering(false)
      setNotice(prev => prev === '正在重新获取 YouTube 音频流…' || prev === '正在重新连接播客音频…' || prev === '代理连接失败，正在尝试节目源直连…' ? null : prev)
      applyPendingSeek()
      updateCachePolicy()
    }
    const recoverPodcastAudio = (outcome: 'retry' | 'failed' | null) => {
      if (!outcome || youtubeModeRef.current) return false
      const rawSrc = audio.getAttribute?.('src') || audio.src || ''
      if (!isPodcastAudioProxy(rawSrc, window.location.origin) && rawSrc !== directPodcastSourceRef.current) return false
      if (outcome === 'failed') {
        setNotice(null)
        setBuffering(false)
        setPlaying(false)
        setError('播客源暂时无法播放，请重试或检查网络')
        audioAttemptRef.current++
        audio.pause()
        return true
      }
      const resumePos = Number.isFinite(audio.currentTime) && audio.currentTime > 0
        ? audio.currentTime : pendingSeekRef.current
      if (resumePos !== null) pendingSeekRef.current = resumePos
      setError(null)
      const direct = directPodcastAudioUrl(rawSrc, window.location.origin)
      audioAttemptRef.current++
      if (direct) {
        // Native media elements can play public HTTPS audio without a CORS-enabled fetch.
        // The same original podcast selected by the user is used, never a third-party substitute.
        directPodcastSourceRef.current = direct
        audio.crossOrigin = null
        audio.removeAttribute('crossorigin')
        setNotice('代理连接失败，正在尝试节目源直连…')
        audio.src = direct
      } else {
        setNotice('正在重新连接播客音频…')
        audio.src = freshPodcastAudioUrl(rawSrc, window.location.origin, ++podcastFreshNonceRef.current)
      }
      startPlayback()
      return true
    }
    const onError = () => {
      if (youtubeModeRef.current) return
      const activeSlug = slugRef.current
      const rawSrc = audio.getAttribute?.('src') || audio.src || ''
      if ((isPodcastAudioProxy(rawSrc, window.location.origin) || rawSrc === directPodcastSourceRef.current) && recoverPodcastAudio(podcastHealthRef.current.failed())) return
      if (activeSlug && rawSrc.includes('/api/youtube/audio') && ytAudioRetriedRef.current !== activeSlug) {
        ytAudioRetriedRef.current = activeSlug
        const resumePos = Number.isFinite(audio.currentTime) && audio.currentTime > 0
          ? audio.currentTime
          : pendingSeekRef.current
        if (resumePos !== null && resumePos > 0) pendingSeekRef.current = resumePos
        const retryUrl = new URL(rawSrc, window.location.origin)
        retryUrl.searchParams.set('fresh', '1')
        retryUrl.searchParams.set('r', String(++ytAudioFreshNonceRef.current))
        setError(null)
        setNotice('正在重新获取 YouTube 音频流…')
        audio.src = `${retryUrl.pathname}${retryUrl.search}`
        startPlayback()
        return
      }
      flushListenProgress()
      setBuffering(false)
      setPlaying(false)
      setNotice(null)
      setError(audioErrorMessage(audio))
      setAudioCachePlayback(slugRef.current, false, true)
    }
    const onStalled = () => {
      if (youtubeModeRef.current) return
      if (!audio.paused) setBuffering(true)
      setAudioCachePlayback(slugRef.current, false, true)
    }
    const onEnded = () => {
      podcastHealthRef.current.cancel()
      flushListenProgress()
      setPlaying(false)
      setBuffering(false)
      updateClock()
      updateCachePolicy()
    }
    const onTimeUpdate = () => {
      podcastHealthRef.current.observe(performance.now(), audio.currentTime)
      sampleListenProgress()
      updateClock()
      updateCachePolicy()
    }
    const healthTimer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') {
        podcastHealthRef.current.seek(performance.now(), audio.currentTime)
        return
      }
      recoverPodcastAudio(podcastHealthRef.current.poll(performance.now(), audio.currentTime))
    }, 1000)
    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('loadedmetadata', onMetadata)
    audio.addEventListener('durationchange', updateClock)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('waiting', onWaiting)
    audio.addEventListener('canplay', onCanPlay)
    audio.addEventListener('error', onError)
    audio.addEventListener('stalled', onStalled)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('progress', updateCachePolicy)
    return () => {
      window.clearInterval(healthTimer)
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('loadedmetadata', onMetadata)
      audio.removeEventListener('durationchange', updateClock)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('waiting', onWaiting)
      audio.removeEventListener('canplay', onCanPlay)
      audio.removeEventListener('error', onError)
      audio.removeEventListener('stalled', onStalled)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('progress', updateCachePolicy)
    }
  }, [audio, flushListenProgress, sampleListenProgress, startPlayback, updateClock, updateCachePolicy])

  useEffect(() => {
    if (!playing) return
    let frame = 0
    let lastPaint = 0
    const tick = (now: number) => {
      const sentences = talkRef.current?.sentences
      const loopSentence = sentences?.[loopSentenceRef.current]
      if (loopRef.current !== 0 && loopSentence && getSubtitleTime() >= loopSentence.end) {
        if (loopRef.current === 999 || loopLeftRef.current > 0) {
          if (loopRef.current !== 999) loopLeftRef.current -= 1
          const targetTime = loopSentence.start + offsetRef.current
          if (youtubeModeRef.current) activeYoutubeBridge()?.seekTo(targetTime)
          else audio.currentTime = targetTime
        } else {
          loopRef.current = 0
          loopSentenceRef.current = -1
          setLoopState(0)
        }
      }
      if (now - lastPaint >= 100) {
        lastPaint = now
        updateClock()
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [activeYoutubeBridge, audio, getSubtitleTime, playing, updateClock])

  useEffect(() => {
    if (!playing) return
    const timer = window.setInterval(() => {
      flushListenProgress()
    }, 5_000)
    return () => window.clearInterval(timer)
  }, [flushListenProgress, playing])

  useEffect(() => () => {
    requestRef.current?.controller.abort()
    flushListenProgress()
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }, [audio, flushListenProgress])

  const toggle = useCallback(() => {
    if (youtubeModeRef.current) {
      if (ytPlayingRef.current) activeYoutubeBridge()?.pause()
      else requestYoutubePlay()
      return
    }
    if (audio.paused) startPlayback()
    else { podcastHealthRef.current.cancel(); audioAttemptRef.current++; audio.pause() }
  }, [activeYoutubeBridge, audio, requestYoutubePlay, startPlayback])

  const pause = useCallback(() => {
    if (youtubeModeRef.current) {
      ytPendingPlayRef.current = null
      setNotice(null)
      activeYoutubeBridge()?.pause()
      return
    }
    podcastHealthRef.current.cancel()
    audioAttemptRef.current++
    audio.pause()
  }, [activeYoutubeBridge, audio])

  const seek = useCallback((time: number) => {
    const requestedTime = Number.isFinite(time) ? time : 0
    const maxDur = getCurrentPlaybackDuration() || requestedTime
    const safeTime = Math.max(0, Math.min(requestedTime, maxDur))
    podcastHealthRef.current.seek(performance.now(), safeTime)
    const targetSentence = sentenceAt(safeTime - offsetRef.current)
    // 用户主动跳句/拖进度时，单句循环应跟随新的句子，不能下一帧跳回旧句。
    if (loopRef.current !== 0 && targetSentence >= 0 && targetSentence !== loopSentenceRef.current) {
      loopSentenceRef.current = targetSentence
      loopLeftRef.current = loopRef.current === 999 ? 0 : loopRef.current
    }
    if (youtubeModeRef.current) {
      ytLastTimeRef.current = safeTime
      const bridge = activeYoutubeBridge()
      if (bridge) bridge.seekTo(safeTime)
      else pendingSeekRef.current = safeTime
    } else if (audio.readyState === HTMLMediaElement.HAVE_NOTHING) {
      pendingSeekRef.current = safeTime
    } else {
      audio.currentTime = safeTime
    }
    setAudioCachePlayback(slugRef.current, false, true)
    setClock(previous => ({ ...previous, time: safeTime, currentIdx: targetSentence }))
  }, [activeYoutubeBridge, audio, getCurrentPlaybackDuration, sentenceAt])

  const skip = useCallback((delta: number) => {
    seek(getCurrentPlaybackTime() + delta)
  }, [getCurrentPlaybackTime, seek])

  /**
   * 打开一集：已经是当前这集且加载好了，就只跳到指定位置 / 接着播，
   * 不重新拉音频（从列表、首页再点一次正在播的那集不能从头缓冲）。
   */
  const playTalk = useCallback((target: string, at?: number) => {
    if (target === slugRef.current && talkRef.current && (youtubeModeRef.current || !audio.error)) {
      if (at !== undefined && Number.isFinite(at)) seek(at)
      if (youtubeModeRef.current) {
        if (!ytPlayingRef.current) requestYoutubePlay()
        return
      }
      if (audio.paused) startPlayback()
      return
    }
    loadTalk(target, at)
  }, [audio, loadTalk, requestYoutubePlay, seek, startPlayback])

  // 重开 App 时把上次没听完的那集挂回来（暂停在原进度，不自动播），迷你播放条随之恢复
  useEffect(() => {
    if (!manifestReady || slugRef.current) return
    const last = Object.entries(loadProgress())
      .filter(([key, entry]) => manifestBySlug.has(key) && entry.pos > 3 && !isFinished(entry))
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0]
    if (last) loadTalk(last[0], undefined, false)
  }, [manifestReady, manifestBySlug, loadTalk])

  const stepSentence = useCallback((direction: 1 | -1) => {
    const sentences = talkRef.current?.sentences
    if (!sentences?.length) return
    const current = sentenceAt(getSubtitleTime())
    const target = Math.max(0, Math.min(sentences.length - 1, current + direction))
    seek(sentences[target].start + offsetRef.current)
  }, [getSubtitleTime, seek, sentenceAt])

  const setRate = useCallback((nextRate: number) => {
    audio.playbackRate = nextRate
    if (youtubeModeRef.current) activeYoutubeBridge()?.setRate(nextRate)
    setRateState(nextRate)
  }, [activeYoutubeBridge, audio])

  const setSubtitleOffset = useCallback((seconds: number) => {
    offsetRef.current = seconds
    setSubtitleOffsetState(seconds)
    saveSettings({ subtitleOffset: seconds })
    updateClock()
  }, [updateClock])

  const setLoop = useCallback((mode: LoopMode) => {
    loopRef.current = mode
    loopLeftRef.current = mode === 999 ? 0 : mode
    setLoopState(mode)
    if (mode === 0) {
      loopSentenceRef.current = -1
      return
    }
    const index = sentenceAt(getSubtitleTime())
    const sentence = talkRef.current?.sentences[index]
    loopSentenceRef.current = index
    if (sentence) {
      const targetTime = sentence.start + offsetRef.current
      if (youtubeModeRef.current) {
        ytLastTimeRef.current = targetTime
        const bridge = activeYoutubeBridge()
        if (bridge) bridge.seekTo(targetTime)
        else pendingSeekRef.current = targetTime
      } else {
        audio.currentTime = targetTime
      }
      updateClock()
    }
  }, [activeYoutubeBridge, audio, getSubtitleTime, sentenceAt, updateClock])

  const cycleLoop = useCallback(() => {
    const order: LoopMode[] = [0, 1, 3, 999]
    setLoop(order[(order.indexOf(loopRef.current) + 1) % order.length])
  }, [setLoop])

  const setQuality = useCallback((nextQuality: AudioQuality) => {
    if (nextQuality === quality) return
    const currentSlug = slugRef.current
    if (!currentSlug) {
      setQualityState(nextQuality)
      saveSettings({ audioQuality: nextQuality })
      return
    }
    const meta = manifestBySlug.get(currentSlug)
    const source = meta?.audioUrls?.[nextQuality]
    if (!source) {
      setError(`这一集缺少${nextQuality === 'high' ? '高' : '标准'}音质地址`)
      return
    }
    setQualityState(nextQuality)
    saveSettings({ audioQuality: nextQuality })
    if (youtubeModeRef.current || source.startsWith('youtube://')) return
    const position = audio.currentTime
    const shouldResume = !audio.paused
    pendingSeekRef.current = position
    podcastHealthRef.current.reset()
    directPodcastSourceRef.current = null
    audioAttemptRef.current++
    audio.pause()
    audio.crossOrigin = 'anonymous'
    const isProxy = source.startsWith('blob:') || source.startsWith('/api/podcasts/audio-proxy') || source.startsWith('/api/youtube/audio')
    const resolvedOffline = source.startsWith('blob:') ? null : offlineSourceForTalk(currentSlug, source, nextQuality)
    audio.src = resolvedOffline?.source ?? source
    if (resolvedOffline && resolvedOffline.quality !== nextQuality) {
      setNotice(`未找到${nextQuality === 'high' ? '高' : '标准'}音质的离线文件，已使用${resolvedOffline.quality === 'high' ? '高' : '标准'}音质`)
    } else {
      setNotice(null)
    }
    if (shouldResume) startPlayback()
    if (!isProxy) {
      cacheTalkForReplay(currentSlug, nextQuality, source)
      if (!shouldResume) updateCachePolicy()
    }
  }, [audio, manifestBySlug, quality, startPlayback, updateCachePolicy])

  const retry = useCallback(() => {
    const currentSlug = slugRef.current
    if (!currentSlug) return
    if (youtubeModeRef.current && ytVideoIdRef.current) {
      pendingSeekRef.current = getCurrentPlaybackTime()
      ytPendingPlayRef.current = ytVideoIdRef.current
      setError(null)
      setNotice('正在重新连接 YouTube 播放器')
      setYoutubeRetry(value => value + 1)
      return
    }
    loadTalk(currentSlug, getCurrentPlaybackTime(), true, { freshAudio: true })
  }, [getCurrentPlaybackTime, loadTalk])

  const setYoutubeVideoMode = useCallback((enabled: boolean) => {
    const currentSlug = slugRef.current
    if (!currentSlug) return
    const meta = manifestBySlug.get(currentSlug)
    if (!meta?.youtubeId && !talkRef.current?.youtubeId) return
    if (enabled === youtubeModeRef.current) return
    loadTalk(currentSlug, getCurrentPlaybackTime(), true, { forceYoutubeVideo: enabled })
  }, [getCurrentPlaybackTime, loadTalk, manifestBySlug])

  // Register Lock Screen / Control Center / AirPods metadata and transport handlers for native audio.
  useEffect(() => {
    if (youtubeVideoMode || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const session = navigator.mediaSession
    if (!talk) return
    try {
      if (typeof MediaMetadata !== 'undefined') {
        session.metadata = new MediaMetadata({
          title: talk.title,
          artist: talk.speaker || talk.show || '每日听力',
          album: talk.show || '每日听力',
          artwork: talk.cover ? [{ src: talk.cover }] : [],
        })
      }
      session.setActionHandler('play', () => startPlayback())
      session.setActionHandler('pause', () => { podcastHealthRef.current.cancel(); audioAttemptRef.current++; audio.pause() })
      session.setActionHandler('seekbackward', d => skip(-(d?.seekOffset || 10)))
      session.setActionHandler('seekforward', d => skip(d?.seekOffset || 10))
      session.setActionHandler('seekto', d => {
        if (typeof d?.seekTime === 'number' && Number.isFinite(d.seekTime)) seek(d.seekTime)
      })
    } catch { /* ignore unsupported mediaSession actions */ }
  }, [audio, seek, skip, startPlayback, talk, youtubeVideoMode])

  useEffect(() => {
    if (youtubeVideoMode || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    try {
      navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
    } catch { /* ignore */ }
  }, [playing, youtubeVideoMode])

  const value = useMemo<PlayerState>(() => ({
    manifest, manifestReady, manifestError, reloadManifest, slug, talk, loading, playing,
    buffering, error, notice, rate, loop, quality, playTalk, retry, toggle, pause, seek, skip,
    stepSentence, setRate, cycleLoop, setLoop, setQuality, sentenceAt,
    subtitleOffset, setSubtitleOffset, getSubtitleTime, refreshTalk,
    youtubeVideoMode, setYoutubeVideoMode, youtubeBridgeReady, youtubeRetry, registerYoutubeBridge, onYoutubeState,
  }), [
    manifest, manifestReady, manifestError, reloadManifest, slug, talk, loading, playing,
    buffering, error, notice, rate, loop, quality, playTalk, retry, toggle, pause, seek, skip,
    stepSentence, setRate, cycleLoop, setLoop, setQuality, sentenceAt,
    subtitleOffset, setSubtitleOffset, getSubtitleTime, refreshTalk,
    youtubeVideoMode, setYoutubeVideoMode, youtubeBridgeReady, youtubeRetry, registerYoutubeBridge, onYoutubeState,
  ])
  const actions = useMemo<PlayerActions>(() => ({ playTalk, flushProgress: flushListenProgress }), [playTalk, flushListenProgress])
  const canPruneEpisodes = customManifestReady && builtinManifest.length > 0
  const catalog = useMemo<CatalogState>(() => ({
    manifest, manifestReady, manifestError, reloadManifest, canPruneEpisodes,
  }), [manifest, manifestReady, manifestError, reloadManifest, canPruneEpisodes])
  const finished = !playing && clock.duration > 0 && clock.time >= clock.duration - 1
  const position = useMemo<PlayerPositionState>(() => ({ currentIdx: clock.currentIdx, finished }), [clock.currentIdx, finished])

  return (
    <CatalogContext.Provider value={catalog}>
      <PlayerContext.Provider value={value}>
        <PlayerActionsContext.Provider value={actions}>
          <PlayerClockContext.Provider value={clock}>
            <PlayerPositionContext.Provider value={position}>
              {children}
            </PlayerPositionContext.Provider>
          </PlayerClockContext.Provider>
        </PlayerActionsContext.Provider>
      </PlayerContext.Provider>
    </CatalogContext.Provider>
  )
}
