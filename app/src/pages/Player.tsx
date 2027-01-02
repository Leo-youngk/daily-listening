import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, Ref, RefObject } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { usePlayer, usePlayerPosition } from '../store/PlayerContext'
import type { LoopMode } from '../store/PlayerContext'
import { loadSettings, saveSettings, toggleFavorite, isFavorite } from '../lib/storage'
import type { Sentence, Settings } from '../lib/types'
import { fmtTime } from '../lib/format'
import {
  ChevronDownIcon, ExternalLinkIcon, Loader2Icon, MinusIcon, PauseIcon, PlayIcon, PlusIcon,
  SkipBackIcon, SkipForwardIcon, SparklesIcon,
} from 'lucide-react'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import DictPanel from '../components/DictPanel'
import type { DictTarget } from '../components/DictPanel'
import { normalizeTerm, tokenizeSentence } from '../lib/lookup'
import { prefetchLookup } from '../lib/dict'
import { goBack } from '../hooks/useHashRoute'
import { wordAt } from '../lib/timeline'
import OfflineControl from '../components/OfflineControl'
import PlaybackScrubber from '../components/PlaybackScrubber'
import Cover from '../components/Cover'
import EpisodeWords from '../components/EpisodeWords'
import Segmented from '../components/Segmented'
import ActionMenu, { MenuItem } from '../components/ActionMenu'
import { useCards } from '../hooks/useCards'
import { useCoverTint } from '../hooks/useCoverTint'
import { isMastered } from '../lib/srs'
import { loadWordbookMap } from '../lib/wordbook'
import type { BookWord } from '../lib/wordbook'
import { showName } from '../lib/types'
import SentenceAiSheet from '../components/SentenceAiSheet'
import type { SentenceTarget } from '../components/SentenceAiSheet'
import { transcribePodcastEpisode } from '../lib/ai'
import type { TranscribePodcastResponse } from '../lib/ai'
import { enablePodcastAsr, findPublishedEpisodeTranscript, getCustomEpisode, refreshYoutubeEpisodeCaptions, saveCustomEpisodeTranscript } from '../lib/podcasts'
import YouTubeEmbed from '../components/YouTubeEmbed'
import PodcastImportSheet from '../components/PodcastImportSheet'
import { resolveSentenceZh, useEpisodeTranslations } from '../hooks/useEpisodeTranslations'
import { useEngineEpisode } from '../hooks/useEngineEpisode'
import { engineStatusText } from '../lib/engine-client'

/** 字幕标注：在学的词铺底色，没学过的六级词加虚下划线；键是 normalizeTerm 后的表面形式 */
type WordMarks = Map<string, 'learning' | 'new'>
type View = Settings['playerView']

const ASR_WINDOW_SEC = 180
const ASR_LOW_WATER_SEC = 75
const ASR_MAX_AUTO_CATCH_UP_SEC = 240
const VIEWS = [['play', '播放'], ['text', '文稿']] as const
const RATES = [0.5, 0.6, 0.7, 0.8, 1, 1.2, 1.5, 2]
/** 倍速胶囊点一下轮换的档位；更多档位在"···"里 */
const LOOPS = [['0', '关'], ['1', '1 次'], ['3', '3 次'], ['999', '无限']] as const
const fmtRate = (r: number) => `${r.toFixed(1)}×`

/** 容器内缓动滚动。iOS Safari 的 scrollIntoView({behavior:'smooth'}) 连续调用会互相打断 */
function animateScroll(box: HTMLElement, to: number, duration = 380) {
  const from = box.scrollTop
  const target = Math.max(0, Math.min(to, box.scrollHeight - box.clientHeight))
  const delta = target - from
  if (Math.abs(delta) < 2) return () => {}
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    box.scrollTop = target
    return () => {}
  }
  let frame = 0
  const started = performance.now()
  const step = (now: number) => {
    const k = Math.min(1, (now - started) / duration)
    box.scrollTop = from + delta * (1 - (1 - k) ** 3)
    if (k < 1) frame = requestAnimationFrame(step)
  }
  frame = requestAnimationFrame(step)
  return () => cancelAnimationFrame(frame)
}

/**
 * 可点词的英文句子。词序与查词接口共用同一套分词，data-w 下标同时也是 Sentence.w 的下标。
 * 高亮态不在这里渲染——由 Player 的 rAF 直接改 class，避免每帧重渲染整个字幕流。
 */
function TokenizedText({ text, scale, sentence, marks, onWord, onPrefetch }: {
  text: string
  scale: number
  sentence: Sentence
  marks: WordMarks
  onWord: (wordIndex: number, sentence: Sentence) => void
  onPrefetch: (wordIndex: number, sentence: Sentence) => void
}) {
  const tokens = useMemo(() => tokenizeSentence(text), [text])
  const nodes: ReactNode[] = []
  let cursor = 0
  tokens.forEach((token, i) => {
    if (token.start > cursor) nodes.push(<span key={`gap-${i}`}>{text.slice(cursor, token.start)}</span>)
    nodes.push(
      <span
        key={`w-${i}`}
        data-w={i}
        onPointerDown={e => {
          if (e.pointerType === 'mouse' && e.button !== 0) return
          onPrefetch(i, sentence)
        }}
        onClick={e => { e.stopPropagation(); onWord(i, sentence) }}
        className={marks.size ? `subtitle-word${markClass(marks.get(normalizeTerm(token.text)))}` : 'subtitle-word'}
      >
        {token.text}
      </span>,
    )
    cursor = token.end
  })
  if (cursor < text.length) nodes.push(<span key="tail">{text.slice(cursor)}</span>)
  return (
    <p lang="en" className="subtitle-english" style={{ fontSize: `${18 * scale}px` }}>{nodes}</p>
  )
}

function markClass(mark?: 'learning' | 'new') {
  return mark ? ` is-${mark}` : ''
}

const SentenceRow = memo(function SentenceRow({ s, zh, pendingActiveZh, active, scale, hideZh, marks, onSeek, onWord, onPrefetch, onExplain }: {
  s: Sentence
  zh: string
  pendingActiveZh: boolean
  active: boolean
  scale: number
  hideZh: boolean
  marks: WordMarks
  onSeek: (s: Sentence) => void
  onWord: (wordIndex: number, sentence: Sentence) => void
  onPrefetch: (wordIndex: number, sentence: Sentence) => void
  onExplain: (s: Sentence) => void
}) {
  return (
    <div
      onClick={() => onSeek(s)}
      aria-current={active ? 'true' : undefined}
      className="subtitle-sentence"
    >
      {/* 时间戳当键盘入口（视觉隐藏）：整行不能做成 button，否则读屏会把一整句当成一个标签吹掉，逐词查词就没了 */}
      <button
        onClick={e => { e.stopPropagation(); onSeek(s) }}
        aria-label={`跳到 ${fmtTime(s.start)}`}
        className="subtitle-timestamp"
      >
        {fmtTime(s.start)}
      </button>
      <div className="subtitle-sentence-head">
        <TokenizedText text={s.en} scale={scale} sentence={s} marks={marks} onWord={onWord} onPrefetch={onPrefetch} />
        <button
          type="button"
          className="subtitle-ai-btn"
          onClick={e => { e.stopPropagation(); onExplain(s) }}
          aria-label="AI 解析并收藏本句"
          title="AI 拆解难句"
        >
          析
        </button>
      </div>
      {!hideZh && zh && (
        <p lang="zh-CN" className="subtitle-translation is-fade-in" style={{ fontSize: `${15 * scale}px` }}>
          {zh}
        </p>
      )}
      {!hideZh && !zh && pendingActiveZh && (
        <p lang="zh-CN" className="subtitle-translation is-pending" style={{ fontSize: `${14 * scale}px` }}>
          译文准备中…
        </p>
      )}
    </div>
  )
})

interface TranscriptHandle {
  scrollToSentence: (index: number) => void
}

/**
 * 长文稿只挂载可见句子与上下各 8 句；滚动不会重建整篇，也不用布局几千个离屏段落。
 * 每句按真实双语高度测量，保留逐词查词与高亮；远距离跳转由索引定位并校准高度。
 */
const SubtitleList = memo(function SubtitleList({ sentences, translations, translationActive, currentIdx, scale, hideZh, marks, onSeek, onWord, onPrefetch, onExplain, onRowsRendered, rootRef, ref }: {
  ref: Ref<TranscriptHandle>
  rootRef: RefObject<HTMLElement | null>
  sentences: Sentence[]
  translations: ReadonlyMap<number, string>
  translationActive: boolean
  currentIdx: number
  scale: number
  hideZh: boolean
  marks: WordMarks
  onSeek: (s: Sentence) => void
  onWord: (wordIndex: number, sentence: Sentence) => void
  onPrefetch: (wordIndex: number, sentence: Sentence) => void
  onExplain: (s: Sentence) => void
  onRowsRendered: () => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const visibleAnchor = useRef<{ index: number; offset: number } | null>(null)
  const restoringAnchor = useRef(false)
  const cancelAnchorRestore = useRef<() => void>(() => {})
  const [geometry, setGeometry] = useState({ width: 342, margin: 4 })
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: sentences.length,
    getScrollElement: () => rootRef.current,
    getItemKey: useCallback(index => sentences[index].i, [sentences]),
    estimateSize: index => {
      const s = sentences[index]
      const zh = resolveSentenceZh(s, translations)
      const width = Math.max(160, geometry.width)
      const english = Math.max(1, Math.ceil(s.en.length * 9.5 * scale / width)) * 27 * scale
      const chinese = hideZh || !zh ? 0 : 6 + Math.ceil(zh.length * 15 * scale / width) * 24 * scale
      return 26 + english + chinese
    },
    scrollMargin: geometry.margin,
    overscan: 8,
    useFlushSync: false,
    useAnimationFrameWithResizeObserver: true,
    directDomUpdates: true,
  })
  // Protect scroll anchor when dynamic translations expand rows strictly above the current viewport.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.start < (instance.scrollOffset ?? 0)
  useLayoutEffect(onRowsRendered)
  useImperativeHandle(ref, () => ({
    scrollToSentence: index => {
      cancelAnchorRestore.current()
      visibleAnchor.current = null
      if (index >= 0 && index < sentences.length) virtualizer.scrollToIndex(index, { align: 'center', behavior: 'auto' })
    },
  }), [virtualizer, sentences.length])

  useLayoutEffect(() => {
    const box = rootRef.current
    if (!box) return
    // 在布局变化前保存可见索引；译文移除后 scrollTop 可能已被浏览器夹到新的末尾。
    const remember = () => {
      if (restoringAnchor.current) return
      const item = virtualizer.getVirtualItemForOffset(box.scrollTop)
      visibleAnchor.current = item ? { index: item.index, offset: Math.max(0, box.scrollTop - item.start) } : null
    }
    remember()
    box.addEventListener('scroll', remember, { passive: true })
    return () => box.removeEventListener('scroll', remember)
  }, [virtualizer, rootRef])

  useLayoutEffect(() => {
    const list = listRef.current
    const box = rootRef.current
    if (!list || !box) return
    const measure = () => {
      const width = list.clientWidth
      const margin = list.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
      setGeometry(previous => {
        if (previous.width === width && Math.abs(previous.margin - margin) < 1) return previous
        return { width, margin }
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [sentences, rootRef])
  useLayoutEffect(() => {
    // 保留句内像素偏移；不能只把整句重新顶到最上面。
    const anchor = visibleAnchor.current
    virtualizer.measure()
    const box = rootRef.current
    if (!anchor || !box) return
    restoringAnchor.current = true
    virtualizer.scrollToIndex(anchor.index, { align: 'start', behavior: 'auto' })
    let attempts = 0
    let frame = 0
    const stop = () => { restoringAnchor.current = false; cancelAnimationFrame(frame) }
    cancelAnchorRestore.current = stop
    const align = () => {
      if (!restoringAnchor.current) return
      const row = box.querySelector<HTMLElement>(`[data-row="${anchor.index}"]`)
      if (row) {
        const rect = row.getBoundingClientRect()
        const delta = rect.top - box.getBoundingClientRect().top + Math.min(anchor.offset, Math.max(0, rect.height - 1))
        if (Math.abs(delta) > 1) box.scrollTop += delta
      }
      if (++attempts < 3) frame = requestAnimationFrame(align)
      else restoringAnchor.current = false
    }
    frame = requestAnimationFrame(align)
    box.addEventListener('pointerdown', stop, { passive: true })
    box.addEventListener('wheel', stop, { passive: true })
    return () => {
      stop()
      box.removeEventListener('pointerdown', stop)
      box.removeEventListener('wheel', stop)
    }
  }, [virtualizer, rootRef, geometry.width, scale, hideZh])

  return (
    <div className="subtitle-list" ref={listRef}>
      <div ref={virtualizer.containerRef} style={{ position: 'relative', width: '100%' }}>
        {virtualizer.getVirtualItems().map(item => {
          const sentence = sentences[item.index]
          const zh = resolveSentenceZh(sentence, translations)
          const isCurrent = item.index === currentIdx
          return (
            <div key={item.key} data-row={item.index} data-index={item.index}
              ref={virtualizer.measureElement} className="subtitle-virtual-row">
              <SentenceRow
                s={sentence}
                zh={zh}
                pendingActiveZh={isCurrent && translationActive}
                active={isCurrent}
                scale={scale}
                hideZh={hideZh}
                marks={marks}
                onSeek={onSeek}
                onWord={onWord}
                onPrefetch={onPrefetch}
                onExplain={onExplain}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
})

/** 预览卡上同步线跟住的词数：当前词和它前面两个词，读起来像一个词组在往前走 */
const READING_SPAN = 3
/** 英文超过这个长度换小一号字，卡片高度固定、换句不跳 */
const LONG_SENTENCE = 110

/**
 * "播放"视图的字幕卡：上一句 · 当前句（双语 + 同步线）· 下一句，像歌词页一样带着上下文。
 * 卡片高度由版面决定、不随句子长短变。同步线由 Player 的 rAF 直接改 class（is-reading），
 * 这里只在换句时重渲染。词与词之间的空白也标上 data-g，线才能连成一条。
 */
const NowLine = memo(function NowLine({ sentence, zh, pendingZh, prev, next, hideZh, onOpen, ref }: {
  sentence: Sentence
  zh: string
  pendingZh: boolean
  prev?: string
  next?: string
  hideZh: boolean
  onOpen: () => void
  ref: Ref<HTMLButtonElement>
}) {
  const text = sentence.en
  const tokens = useMemo(() => tokenizeSentence(text), [text])
  const nodes: ReactNode[] = []
  let cursor = 0
  tokens.forEach((token, i) => {
    if (token.start > cursor) nodes.push(<span key={`g-${i}`} data-g={i}>{text.slice(cursor, token.start)}</span>)
    nodes.push(<span key={`w-${i}`} data-w={i}>{token.text}</span>)
    cursor = token.end
  })
  if (cursor < text.length) nodes.push(<span key="tail">{text.slice(cursor)}</span>)
  return (
    <button ref={ref} type="button" className="now-line" data-idx={sentence.i} onClick={onOpen} aria-label="当前句，点开完整文稿">
      <p lang="en" className="now-line-ctx is-prev" aria-hidden>{prev}</p>
      <span className="now-line-current">
        <p lang="en" className={cn('now-line-en', text.length > LONG_SENTENCE && 'is-long')}>{nodes}</p>
        {!hideZh && zh && <p lang="zh-CN" className="now-line-zh is-fade-in">{zh}</p>}
        {!hideZh && !zh && pendingZh && <p lang="zh-CN" className="now-line-zh is-pending">译文准备中…</p>}
      </span>
      <p lang="en" className="now-line-ctx is-next" aria-hidden>{next}</p>
      <ChevronDownIcon className="now-line-expand" aria-hidden />
    </button>
  )
})

/** 设置面板里的一行：左标题（可带说明），右控件 */
function SettingRow({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return (
    <div className="group-row">
      <div className="min-w-0">
        <p className="group-row-label">{label}</p>
        {note && <p className="group-row-sub">{note}</p>}
      </div>
      {children}
    </div>
  )
}

export default function Player({ slug }: { slug: string }) {
  const p = usePlayer()
  const { sentenceAt, getSubtitleTime, subtitleOffset, seek } = p
  const position = usePlayerPosition()
  const [settings, setSettings] = useState(loadSettings)
  const [dict, setDict] = useState<DictTarget | null>(null)
  const [sentenceTarget, setSentenceTarget] = useState<SentenceTarget | null>(null)
  const [transcribing, setTranscribing] = useState(false)
  const [transcriptionMode, setTranscriptionMode] = useState<'existing' | 'asr'>('existing')
  const autoCaptionAttempt = useRef<string | null>(null)
  const autoYoutubeRepairAttempt = useRef<string | null>(null)
  useEffect(() => { autoYoutubeRepairAttempt.current = null }, [slug])
  const [reconnect, setReconnect] = useState(0)
  useEffect(() => {
    const online = () => { autoCaptionAttempt.current = null; setReconnect(n => n + 1) }
    window.addEventListener('online', online)
    return () => window.removeEventListener('online', online)
  }, [])
  const [transcribeError, setTranscribeError] = useState<string | null>(null)
  const transcriptionAbort = useRef<AbortController | null>(null)
  useEffect(() => {
    setTranscribing(false)
    setTranscribeError(null)
    return () => {
      transcriptionAbort.current?.abort()
      transcriptionAbort.current = null
    }
  }, [slug])
  const [showSettings, setShowSettings] = useState(false)
  const [publisherHint, setPublisherHint] = useState<{ title: string; author: string } | null>(null)
  const [showWords, setShowWords] = useState(false)
  const [scrubbing, setScrubbing] = useState(false)
  const [following, setFollowing] = useState(true)
  const followingRef = useRef(true)
  const { cards } = useCards()
  const [book, setBook] = useState<Map<string, BookWord> | null>(null)
  useEffect(() => {
    loadWordbookMap().then(setBook).catch(() => setBook(null))
  }, [])
  const [, force] = useState(0)
  const view: View = settings.playerView
  const scrollBoxRef = useRef<HTMLElement>(null)
  const transcriptRef = useRef<TranscriptHandle>(null)
  const touching = useRef(false)
  const scrollRevision = useRef(0)
  const cancelScroll = useRef<() => void>(() => {})
  const scrollRunningUntil = useRef(0)
  const panelWasOpen = useRef(false)
  const follow = useRef({ playing: p.playing, enabled: settings.autoScroll, blocked: false })
  follow.current = {
    playing: p.playing,
    enabled: settings.autoScroll,
    blocked: !!dict || !!sentenceTarget || showSettings || showWords || scrubbing || view !== 'text',
  }
  const followPosition = useRef({ idx: -1, line: -1 })
  const resumeAfterSentence = useRef(-1)

  const painted = useRef<{ row: HTMLElement | null; spans: HTMLElement[]; idx: number; word: number; revision: number }>(
    { row: null, spans: [], idx: -1, word: -1, revision: -1 },
  )
  const previewRef = useRef<HTMLButtonElement>(null)
  const previewPainted = useRef({ idx: -1, word: -2 })
  const invalidateWords = useCallback(() => { painted.current.revision = -1 }, [])
  const interruptFollow = useCallback(() => {
    if (followingRef.current) {
      followingRef.current = false
      setFollowing(false)
    }
    cancelScroll.current()
    scrollRunningUntil.current = 0
  }, [])

  const fav = isFavorite(slug)
  const talk = p.talk?.slug === slug ? p.talk : null
  const meta = useMemo(() => p.manifest.find(item => item.slug === slug), [p.manifest, slug])
  // The list already has this metadata. Do not blank the page while subtitles load.
  const displayTalk = talk ?? meta
  const sentences = talk?.sentences ?? []
  const tint = useCoverTint(displayTalk?.cover)

  // Current playback time synced to sentence transitions/seeks for predictive subtitle buffering
  const activeSentenceStart = sentences[position.currentIdx]?.start ?? Math.max(0, getSubtitleTime())
  // Cloud engine: captions, gap filling and whole-episode translation run without the player.
  const refreshTalk = p.refreshTalk
  const engine = useEngineEpisode({
    talk,
    time: activeSentenceStart,
    onCaptionsChanged: useCallback(() => { void refreshTalk(slug) }, [refreshTalk, slug]),
  })
  const {
    translations: streamedTranslations,
    task: translationTask,
    retry: retryTranslation,
  } = useEpisodeTranslations({
    talk,
    currentTime: activeSentenceStart,
    playbackRate: settings.rate,
    hideZh: settings.hideZh,
    engineManaged: engine.managed,
  })
  const translationsRef = useRef(streamedTranslations)
  translationsRef.current = streamedTranslations
  const translationActive = engine.managed
    ? engine.progress?.translation === 'running' || engine.progress?.translation === 'rate_limited'
    : Boolean(
      translationTask
      && (translationTask.status === 'queued' || translationTask.status === 'running' || translationTask.status === 'retrying'),
    )

  // 虚线只标六级新增词：四级基础词大多已经会了，全标出来满屏都是线
  const marks = useMemo<WordMarks>(() => {
    const out: WordMarks = new Map()
    if (!talk || !settings.markWords) return out
    for (const [surface, lemma] of Object.entries(talk.lemmas ?? {})) {
      const card = cards.get(lemma)
      if (!card) {
        if (book?.get(lemma)?.tier === 6) out.set(surface, 'new')
      } else if (card.status === 'learning' && !isMastered(card)) out.set(surface, 'learning')
    }
    return out
  }, [talk, cards, book, settings.markWords])
  const sentencesRef = useRef<Sentence[]>(sentences)
  sentencesRef.current = sentences

  // 导入记录会晚于导航进入目录，等目标条目出现后再起播。
  useEffect(() => {
    if (meta && p.slug !== slug) p.playTalk(slug)
  }, [meta, slug, p.slug, p.playTalk])

  // 应用倍速
  useEffect(() => { p.setRate(settings.rate) }, [settings.rate]) // eslint-disable-line

  /**
   * 词级高亮直接改 DOM class，不进 React 渲染路径。
   * 只更新可见句子的词，不让逐词时钟进入 React 渲染路径。
   */
  const syncWords = useCallback(() => {
    const box = scrollBoxRef.current
    if (!box) return
    const time = getSubtitleTime()
    const idx = sentenceAt(time)
    const state = painted.current
    const position = followPosition.current
    const canFollow = idx >= 0 && follow.current.playing && follow.current.enabled && !follow.current.blocked
      && !touching.current && followingRef.current && resumeAfterSentence.current !== idx

    if (idx !== state.idx || (state.row !== null && !state.row.isConnected)
      || (!state.row && state.revision !== scrollRevision.current)) {
      if (state.row?.isConnected) {
        for (const span of state.spans) span.classList.remove('is-spoken')
      }
      const row = idx < 0 ? null : box.querySelector<HTMLElement>(`[data-row="${idx}"]`)
      state.row = row
      state.spans = row ? Array.from(row.querySelectorAll<HTMLElement>('[data-w]')) : []
      state.idx = idx
      state.word = -2
      state.revision = scrollRevision.current
    }
    if (!state.spans.length) {
      // 用户回看时当前句可以完全离屏；恢复跟读时先按索引挂载它，再做词级跟随。
      if (canFollow && position.idx !== idx && performance.now() >= scrollRunningUntil.current) {
        transcriptRef.current?.scrollToSentence(idx)
        position.idx = idx
        position.line = -1
      }
      return
    }

    // 没有词级时间轴的篇目只做整句高亮，不用句内比例伪造词级进度
    const word = wordAt(sentencesRef.current[idx]?.w, time)
    const wordChanged = word !== state.word

    // 先读取位置，再改高亮 class，避免一帧内交错读写触发布局刷新。
    let scrollTarget: number | null = null
    if (canFollow && (wordChanged || position.idx !== idx || position.line === -1)) {
      const anchor = state.spans[word] ?? state.spans[0]
      const line = anchor.offsetTop
      if ((position.idx !== idx || position.line !== line) && performance.now() >= scrollRunningUntil.current) {
        const top = anchor.getBoundingClientRect().top - box.getBoundingClientRect().top
        const height = box.clientHeight
        position.idx = idx
        position.line = line
        if (top < height * 0.28 || top > height * 0.54) scrollTarget = box.scrollTop + top - height * 0.4
      }
    }
    if (scrollTarget !== null) {
      cancelScroll.current()
      scrollRunningUntil.current = performance.now() + 400
      cancelScroll.current = animateScroll(box, scrollTarget, 400)
    }
    if (wordChanged) {
      state.spans[state.word]?.classList.remove('is-spoken')
      state.spans[word]?.classList.add('is-spoken')
      state.word = word
    }
  }, [sentenceAt, getSubtitleTime])

  /** 预览卡的同步线：同样直接改 DOM，不进 React 渲染 */
  const syncPreview = useCallback(() => {
    const box = previewRef.current
    if (!box) return
    const time = getSubtitleTime()
    const idx = sentenceAt(time)
    const sentence = sentencesRef.current[idx]
    // 卡片还没换到这一句（React 下一次渲染才换），先不画
    if (!sentence || box.dataset.idx !== String(sentence.i)) return
    const word = wordAt(sentence.w, time)
    const state = previewPainted.current
    if (state.idx === idx && state.word === word) return
    for (const el of box.querySelectorAll('.is-reading')) el.classList.remove('is-reading')
    state.idx = idx
    state.word = word
    if (word < 0) return
    const from = Math.max(0, word - READING_SPAN + 1)
    for (let k = from; k <= word; k++) {
      box.querySelector(`[data-w="${k}"]`)?.classList.add('is-reading')
      if (k > from) box.querySelector(`[data-g="${k}"]`)?.classList.add('is-reading')
    }
  }, [sentenceAt, getSubtitleTime])

  useEffect(() => {
    painted.current = { row: null, spans: [], idx: -1, word: -1, revision: -1 }
    previewPainted.current = { idx: -1, word: -2 }
    followPosition.current = { idx: -1, line: -1 }
    resumeAfterSentence.current = -1
    followingRef.current = true
    setFollowing(true)
    cancelScroll.current()
  }, [talk])

  // 切到"文稿"时直接定位到正在读的句子，不从顶部滚一路动画
  useLayoutEffect(() => {
    const box = scrollBoxRef.current
    if (view !== 'text' || !box) return
    const idx = sentenceAt(getSubtitleTime())
    transcriptRef.current?.scrollToSentence(idx)
    followPosition.current = { idx, line: -1 }
    resumeAfterSentence.current = -1
    followingRef.current = true
    setFollowing(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, talk])

  // 只同步可见视图；弹层、拖动与后台暂停绘制，音频继续由全局播放器管理。
  useEffect(() => {
    if (!p.playing || dict || showSettings || showWords || scrubbing) return
    let frame = 0
    let lastPaint = 0
    const tick = (now: number) => {
      if (now - lastPaint >= 32) {
        lastPaint = now
        if (view === 'text') syncWords()
        else syncPreview()
      }
      frame = requestAnimationFrame(tick)
    }
    const start = () => {
      cancelAnimationFrame(frame)
      if (!document.hidden) frame = requestAnimationFrame(tick)
    }
    start()
    document.addEventListener('visibilitychange', start)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', start)
    }
  }, [p.playing, view, dict, showSettings, showWords, scrubbing, syncWords, syncPreview])

  useEffect(() => {
    if (dict || showSettings || showWords || scrubbing || document.hidden) return
    if (view === 'text') syncWords()
    else syncPreview()
  })

  // 暂停、弹层、改变排版时终止旧动画；恢复播放后重新测量实际文字行。
  useEffect(() => {
    cancelScroll.current()
    scrollRunningUntil.current = 0
    followPosition.current.line = -1
    const panelOpen = !!dict || showSettings || showWords
    if (!panelOpen && panelWasOpen.current) resumeAfterSentence.current = sentenceAt(getSubtitleTime())
    panelWasOpen.current = panelOpen
    return () => cancelScroll.current()
  }, [p.playing, settings.autoScroll, settings.fontScale, settings.hideZh, dict, showSettings, showWords, scrubbing, sentenceAt, getSubtitleTime])

  useEffect(() => {
    const box = scrollBoxRef.current
    if (!box) return
    const observer = new ResizeObserver(() => { followPosition.current.line = -1 })
    observer.observe(box)
    // 支持 CSS 边界控制的浏览器直接用原生滚动，不让每次触摸移动等待主线程。
    if (CSS.supports('overscroll-behavior-y', 'none')) return () => observer.disconnect()
    // 旧版 iOS 不支持 overscroll-behavior，边界手势显式拦截，正文内部仍用原生滚动。
    let lastY = 0
    const start = (event: TouchEvent) => { lastY = event.touches[0]?.clientY ?? 0 }
    const move = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? lastY
      const delta = y - lastY
      lastY = y
      if (event.touches.length > 1 || (delta > 0 && box.scrollTop <= 0)
        || (delta < 0 && box.scrollTop + box.clientHeight >= box.scrollHeight - 1)) {
        if (event.cancelable) event.preventDefault()
      }
    }
    box.addEventListener('touchstart', start, { passive: true })
    box.addEventListener('touchmove', move, { passive: false })
    return () => {
      observer.disconnect()
      box.removeEventListener('touchstart', start)
      box.removeEventListener('touchmove', move)
    }
  }, [])

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    saveSettings(patch)
    setSettings(s => ({ ...s, ...patch }))
  }, [])

  const followAt = useCallback((time: number) => {
    cancelScroll.current()
    scrollRunningUntil.current = 0
    const idx = sentenceAt(time - subtitleOffset)
    followPosition.current = { idx, line: -1 }
    resumeAfterSentence.current = -1
    followingRef.current = true
    setFollowing(true)
    if (view === 'text') transcriptRef.current?.scrollToSentence(idx)
  }, [sentenceAt, subtitleOffset, view])
  // 保持引用稳定，让虚拟列表中的 SentenceRow memo 生效。
  const handleSeek = useCallback((sen: Sentence) => {
    const time = sen.start + subtitleOffset
    seek(time)
    followAt(time)
  }, [seek, subtitleOffset, followAt])
  const stepSentence = (direction: 1 | -1) => {
    const index = sentenceAt(getSubtitleTime())
    const sentence = sentences[Math.max(0, Math.min(sentences.length - 1, index + direction))]
    if (sentence) handleSeek(sentence)
  }
  const handleWord = useCallback((wordIndex: number, sen: Sentence) => {
    const token = tokenizeSentence(sen.en)[wordIndex]
    if (!token) return
    const zh = resolveSentenceZh(sen, translationsRef.current)
    setDict({
      word: normalizeTerm(token.text),
      wordIndex,
      sentence: sen.en,
      sentenceZh: zh || undefined,
      slug,
      sentenceIdx: sen.i,
      startTime: sen.start,
      endTime: sen.end,
    })
  }, [slug])
  const handlePrefetch = useCallback((wordIndex: number, sen: Sentence) => {
    prefetchLookup(sen.en, wordIndex)
  }, [])
  const handleExplainSentence = useCallback((sen: Sentence) => {
    setSentenceTarget({
      sentence: sen.en,
      sourceType: 'podcast',
      sourceId: slug,
      sourceTitle: displayTalk?.title || slug,
    })
  }, [slug, displayTalk?.title])

  // Load missing English captions or retry an incomplete caption/transcription.
  // Once English sentences are saved, TranslationScheduler automatically streams Chinese without manual clicks.
  const handleGenerateSubtitles = useCallback(async (mode: 'existing' | 'asr' | 'resume' | 'repair' = 'asr') => {
    if (transcriptionAbort.current) return
    const controller = new AbortController()
    transcriptionAbort.current = controller
    setTranscriptionMode(mode === 'existing' || mode === 'repair' ? 'existing' : 'asr')
    setTranscribing(true)
    setTranscribeError(null)
    try {
      const ep = await getCustomEpisode(slug)
      if (!ep) throw new Error('未找到导入播客记录')
      controller.signal.throwIfAborted()
      if (ep.youtubeId) {
        if (mode === 'repair' || !ep.sentences.length || ep.transcriptPartial) await refreshYoutubeEpisodeCaptions(slug, mode === 'repair')
        await p.refreshTalk(slug)
        return
      }
      let publishedUrl = ep.transcriptUrl
      if (mode === 'existing') {
        try {
          publishedUrl = await findPublishedEpisodeTranscript(ep, controller.signal)
        } catch (error) {
          if (controller.signal.aborted) throw error
          throw new Error('播客源暂时无法检查原字幕，可重试；未启动 AI 识别')
        }
        if (!publishedUrl) {
          setTranscribeError('当前未找到发布方提供的字幕。需要时，可用 AI 识别这段音频。')
          return
        }
      }
      if (mode === 'resume' && (!ep.asrEnabled || ep.captionSource === 'rss')) return
      if (mode === 'asr') await enablePodcastAsr(slug)
      const saveProgress = async (partial: TranscribePodcastResponse) => {
        controller.signal.throwIfAborted()
        await saveCustomEpisodeTranscript(slug, partial.sentences, partial.keywords,
          partial.source === 'official' ? partial.transcriptPartial : partial.partialClip, {
            timestampsUnaligned: partial.timestampsUnaligned,
            asrCoveredSec: partial.coveredSec,
            asrRemoteCursor: partial.remoteCursor ?? null,
            isCurrent: () => !controller.signal.aborted,
            captionSource: partial.source === 'official' ? 'rss' : 'asr',
          })
        await p.refreshTalk(slug)
      }
      const work = async (): Promise<void> => {
        const latest = await getCustomEpisode(slug)
        if (!latest) return
        controller.signal.throwIfAborted()
        const covered = latest.asrCoveredSec ?? 0
        const playhead = Math.max(0, getSubtitleTime())
        if (mode === 'resume' && (playhead < covered - ASR_LOW_WATER_SEC
          || playhead > covered + ASR_MAX_AUTO_CATCH_UP_SEC
          || (latest.sentences.length > 0 && !latest.transcriptPartial))) return
        let lastSaved: TranscribePodcastResponse | undefined
        const result = await transcribePodcastEpisode({
          audioUrl: latest.audioUrl || undefined,
          audioBlob: latest.localAudioBlob,
          mimeType: latest.localAudioMime,
          title: latest.title,
          duration: latest.duration,
          transcriptUrl: publishedUrl,
          officialOnly: mode === 'existing',
          resumeFromSec: latest.asrCoveredSec,
          remoteCursor: latest.asrRemoteCursor,
          existingSentences: latest.sentences,
          targetCoveredSec: Math.min(covered + ASR_WINDOW_SEC,
            Math.max(covered + ASR_LOW_WATER_SEC, playhead + ASR_WINDOW_SEC)),
        }, controller.signal, async partial => {
          await saveProgress(partial)
          lastSaved = partial
        })
        if (lastSaved !== result) await saveProgress(result)
      }
      // Serialize across tabs where supported; the DB is reread after obtaining
      // the lock, so retries start after the most recently committed block.
      if (navigator.locks) {
        await navigator.locks.request(`episode-captions:${slug}`, { signal: controller.signal }, work)
      } else {
        await work()
      }
    } catch (err) {
      if (!controller.signal.aborted) setTranscribeError(err instanceof Error ? err.message : 'AI 生成字幕失败，请稍后重试')
    } finally {
      if (transcriptionAbort.current === controller) {
        transcriptionAbort.current = null
        setTranscribing(false)
      }
    }
  }, [slug, p, getSubtitleTime])

  useEffect(() => {
    if (engine.managed || !talk?.isCustom || sentences.length > 0 || transcribing) return
    if (!talk.youtubeId && !talk.canCheckPublishedTranscript) return
    if (navigator.onLine === false || autoCaptionAttempt.current === slug) return
    autoCaptionAttempt.current = slug
    // Automatic lookup is source-only: an absent track or a transient error
    // must not quietly submit the audio to speech recognition.
    void handleGenerateSubtitles('existing')
  }, [engine.managed, handleGenerateSubtitles, sentences.length, slug, talk?.isCustom, talk?.youtubeId, talk?.canCheckPublishedTranscript, transcribing, reconnect])

  useEffect(() => {
    if (engine.managed || talk?.slug !== slug || !talk.youtubeId || !talk.transcriptPartial || !sentences.length
      || !(talk.duration > 0) || transcribing || navigator.onLine === false
      || autoYoutubeRepairAttempt.current === slug) return
    // Partial English is already usable. Try the deeper source search once for
    // this opening, and never make another repair just because captions changed.
    autoYoutubeRepairAttempt.current = slug
    void handleGenerateSubtitles('repair')
  }, [engine.managed, handleGenerateSubtitles, sentences.length, slug, talk, transcribing, reconnect])

  // Reading and playback need a short forward buffer, not the whole audio.
  // Closing iOS may suspend work; reopening restores the last saved chunk.
  useEffect(() => {
    if (engine.managed || !talk?.asrEnabled || !talk.originalAudioUrl || talk.youtubeId
      || talk.captionSource === 'rss' || (!talk.transcriptPartial && sentences.length > 0)
      || transcribing || transcribeError) return
    const refill = () => {
      if (document.hidden || navigator.onLine === false || transcriptionAbort.current) return
      const playhead = getSubtitleTime()
      const covered = talk.asrCoveredSec ?? 0
      if (playhead >= covered - ASR_LOW_WATER_SEC && playhead <= covered + ASR_MAX_AUTO_CATCH_UP_SEC) {
        void handleGenerateSubtitles('resume')
      }
    }
    refill()
    const timer = window.setInterval(refill, 5000)
    document.addEventListener('visibilitychange', refill)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refill)
    }
  }, [engine.managed, talk, sentences.length, transcribing, transcribeError, handleGenerateSubtitles, getSubtitleTime])

  // Quiet failure notice ONLY after automatic recovery fails. No manual translation trigger in normal flow.
  const translationErrorBanner = !engine.managed && !settings.hideZh && translationTask?.status === 'failed' ? (
    <div role="status" className="player-translation-fallback">
      <span>中文翻译暂时不可用，英文字幕仍可正常使用。</span>
      <button type="button" className="row-button" onClick={retryTranslation}>重试</button>
    </div>
  ) : null

  const openText = useCallback(() => updateSettings({ playerView: 'text' }), []) // eslint-disable-line react-hooks/exhaustive-deps
  const nowIdx = sentences[position.currentIdx] ? position.currentIdx : 0
  const outsideCaptionCoverage = !!(talk?.transcriptPartial && !talk.timestampsUnaligned && sentences.length && position.currentIdx < 0)
  const nowSentence = outsideCaptionCoverage ? undefined : sentences[nowIdx]
  const nowSentenceZh = nowSentence ? resolveSentenceZh(nowSentence, streamedTranslations) : ''
  const showYoutubeEmbed = Boolean(displayTalk?.youtubeId && p.youtubeVideoMode)
  const close = () => {
    if (showYoutubeEmbed && !p.youtubeBridgeReady) p.pause()
    goBack('/programs')
  }
  const finished = !!talk && position.finished
  const buffering = p.buffering && !p.loading

  const engineLine = engine.managed ? engineStatusText(engine.progress, !talk?.timestampsUnaligned) : null
  const status = (
    <>
      {!p.manifestReady && !p.manifestError && <p role="status" className="player-status">正在加载节目清单…</p>}
      {p.manifestError && (
        <div role="alert" className="player-status is-error">
          <p>{p.manifestError}</p>
          <button className="pill-button is-soft is-small" onClick={p.reloadManifest}>重新加载</button>
        </div>
      )}
      {p.loading && <p role="status" className="player-status">正在读取节目资料与字幕…</p>}
      {p.error && (
        <div role="alert" className="player-status is-error">
          <p>{p.error}</p>
          <div className="yt-diagnostic-actions">
            <button type="button" className="pill-button is-soft is-small" onClick={p.retry}>重新加载</button>
            {displayTalk?.youtubeId && !showYoutubeEmbed && (
              <>
                <button type="button" onClick={() => p.setYoutubeVideoMode(true)}>切换原视频播放</button>
                <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(displayTalk.youtubeId)}`} target="_blank" rel="noreferrer">在 YouTube 打开</a>
                <button type="button" onClick={() => { p.pause(); setPublisherHint({ title: displayTalk.title, author: displayTalk.speaker ?? '' }) }}>查找发布方播客音频</button>
              </>
            )}
          </div>
        </div>
      )}
      {p.notice && !p.error && <p role="status" className="player-notice">{p.notice}</p>}
      {displayTalk?.captionSource === 'publisher' && (
        <p className="player-notice">节目官方文稿 · 按段落时间同步</p>
      )}
      {displayTalk?.captionSource === 'rss' && (
        <p className="player-notice">发布方文稿</p>
      )}
      {displayTalk?.timestampsUnaligned && (
        <p className="player-notice">当前文稿暂无精确时间轴，可对照收听</p>
      )}
      {engine.managed && engineLine && <p role="status" className="player-notice">{engineLine}</p>}
      {!engine.managed && displayTalk?.transcriptPartial && (
        <div className="player-notice">
          <div className="flex items-center justify-between gap-2">
            <span>{displayTalk.youtubeId ? '当前仅获取到部分英文字幕'
              : transcribing && displayTalk.asrCoveredSec ? `已识别至 ${Math.floor(displayTalk.asrCoveredSec / 60)}:${String(Math.floor(displayTalk.asrCoveredSec % 60)).padStart(2, '0')}`
              : '当前仅有部分英文字幕'}</span>
            {talk?.isCustom && (
              <button type="button" className="row-button" disabled={transcribing} onClick={() => void handleGenerateSubtitles(displayTalk.captionSource === 'rss' ? 'existing' : 'asr')}>
                {transcribing ? '正在补全…' : displayTalk.youtubeId || displayTalk.captionSource === 'rss' ? '重试补全' : '继续识别后续'}
              </button>
            )}
          </div>
          {transcribeError && <p role="status" className="player-ai-sub-err">{transcribeError}</p>}
        </div>
      )}
      {translationErrorBanner}
    </>
  )

  const missingCaptions = (textView = false) => engine.managed ? (
    <div className={cn('quiet-caption-action player-ai-sub-card', textView && 'is-text-view')}>
      <div className="player-ai-sub-copy">
        <strong>{engineStatusText(engine.progress) ?? '正在准备字幕'}</strong>
      </div>
    </div>
  ) : (
    <div className={cn('quiet-caption-action player-ai-sub-card', textView && 'is-text-view')}>
      <div className="player-ai-sub-copy">
        <strong>{talk?.youtubeId ? '获取视频字幕' : '还没有英文字幕'}</strong>
      </div>
      {!talk?.youtubeId && talk?.canCheckPublishedTranscript && !transcribing && (
        <button type="button" className="row-button" onClick={() => void handleGenerateSubtitles('existing')}>重查原字幕</button>
      )}
      <button
        type="button"
        className={cn('pill-button', !textView && 'is-small')}
        onClick={() => void handleGenerateSubtitles(talk?.youtubeId ? 'existing' : 'asr')}
        disabled={transcribing}
      >
        {transcribing ? <><Loader2Icon className="spin" /> {transcriptionMode === 'existing' ? '正在检查原字幕…' : '正在识别英文…'}</>
          : <><SparklesIcon /> {talk?.youtubeId ? '重新获取视频字幕' : 'AI 识别英文'}</>}
      </button>
      {transcribeError && !talk?.transcriptPartial && <p role="status" className="player-ai-sub-err">{transcribeError}</p>}
    </div>
  )

  const scrubber = (
    <PlaybackScrubber onLoopSettings={() => setShowSettings(true)} onSeekCommit={followAt} onScrubChange={setScrubbing} />
  )

  const toggleButton = (
    <button className="player-toggle" onClick={p.toggle} aria-label={p.playing ? '暂停' : '播放'} aria-busy={buffering || undefined}>
      {buffering ? <span className="player-spinner" /> : p.playing ? <PauseIcon /> : <PlayIcon />}
    </button>
  )
  // 播放、文稿两个视图共用一排：上一句 · 播放 · 下一句；倍速与词汇收进播放选项
  const transport = (
    <div className="player-transport">
      <button className="player-step" onClick={() => stepSentence(-1)} aria-label="上一句"><SkipBackIcon /></button>
      {toggleButton}
      <button className="player-step" onClick={() => stepSentence(1)} aria-label="下一句"><SkipForwardIcon /></button>
    </div>
  )

  const pageStyle = (tint ? { '--tint': tint } : undefined) as CSSProperties | undefined

  return (
    <div className={cn('player-page', view === 'play' ? 'is-play' : 'is-text', showYoutubeEmbed && 'has-youtube')} style={pageStyle}>
      <header className="player-top safe-top">
        <button className="player-icon" onClick={close} aria-label="收起">
          <ChevronDownIcon />
        </button>
        <Segmented
          className="player-switch"
          value={view}
          options={VIEWS}
          label="播放页视图"
          onChange={v => updateSettings({ playerView: v })}
        />
        <ActionMenu label="播放选项">
          <MenuItem className="app-menu-item" disabled={!talk} onSelect={() => setShowWords(true)}>本集词汇</MenuItem>
          {displayTalk?.youtubeId && (
            <MenuItem className="app-menu-item" onSelect={() => p.setYoutubeVideoMode(!p.youtubeVideoMode)}>
              {p.youtubeVideoMode ? '切换为纯音频播放' : '切换为原视频播放'}
            </MenuItem>
          )}
          {talk?.youtubeId && !engine.managed && (
            <MenuItem className="app-menu-item" disabled={transcribing} onSelect={() => void handleGenerateSubtitles('repair')}>重新找原字幕</MenuItem>
          )}
          <MenuItem className="app-menu-item" onSelect={() => { toggleFavorite(slug); force(x => x + 1) }}>{fav ? '取消收藏' : '收藏节目'}</MenuItem>
          <MenuItem className="app-menu-item" onSelect={() => setShowSettings(true)}>播放设置 · {fmtRate(settings.rate)}</MenuItem>
        </ActionMenu>
      </header>

      {/* 可选原视频模式：切换「播放 / 文稿」时不卸载，持续同步画面与双语字幕 */}
      {showYoutubeEmbed && displayTalk?.youtubeId && (
        <div className="yt-player-wrap">
          <YouTubeEmbed
              videoId={displayTalk.youtubeId}
              initialRate={settings.rate}
              retryToken={p.youtubeRetry}
              onRetry={p.retry}
              onFindPublisherAudio={() => {
                p.pause()
                setPublisherHint({ title: displayTalk.title, author: displayTalk.speaker ?? '' })
              }}
              onRegister={p.registerYoutubeBridge}
              onStateChange={p.onYoutubeState}
          />
        </div>
      )}

      {/* 播放：封面 · 标题 · 大按钮 */}
      {view === 'play' && <section className="player-now overflow-y-auto no-scrollbar vertical-scroll" aria-label="正在播放">
        {!showYoutubeEmbed && (
          <div className="player-now-art">
            <Cover src={displayTalk?.cover} className="player-now-cover" alt="" />
          </div>
        )}
        <div className="player-now-head">
          <div className="min-w-0 flex-1">
            <h1 className="player-now-title" tabIndex={-1}>{displayTalk?.title ?? '加载中…'}</h1>
            {displayTalk && <p className="player-now-series">{showName(displayTalk)}</p>}
          </div>

        </div>
        {nowSentence ? (
          <NowLine
            ref={previewRef}
            sentence={nowSentence}
            zh={nowSentenceZh}
            pendingZh={translationActive}
            prev={sentences[nowIdx - 1]?.en}
            next={sentences[nowIdx + 1]?.en}
            hideZh={settings.hideZh}
            onOpen={openText}
          />
        ) : outsideCaptionCoverage ? (
          <p className="player-notice">当前播放位置暂无英文字幕</p>
        ) : talk?.isCustom ? (
          missingCaptions()
        ) : (
          <div className="now-line skeleton" aria-hidden />
        )}
        {status}
        {finished && (
          <button className="player-finish-inline" onClick={() => setShowWords(true)}>听完了 · 清点本集生词</button>
        )}
        <div className="player-now-controls">
          {scrubber}
          {transport}
        </div>
      </section>}

      {/* 文稿：双语字幕 + 底部控制卡 */}
      <main
        ref={scrollBoxRef}
        hidden={view !== 'text'}
        aria-label="双语字幕"
        onWheel={interruptFollow}
        onScroll={() => { scrollRevision.current++ }}
        onTouchStart={() => { touching.current = true; cancelScroll.current(); scrollRunningUntil.current = 0 }}
        onTouchMove={interruptFollow}
        onTouchEnd={() => { touching.current = false }}
        onTouchCancel={() => { touching.current = false }}
        onKeyDown={e => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) interruptFollow() }}
        className="subtitle-scroll min-h-0 flex-1 overflow-y-auto no-scrollbar vertical-scroll"
      >
        {status}
        {view === 'text' && talk?.isCustom && sentences.length === 0 && missingCaptions(true)}
        {view === 'text' && talk && sentences.length > 0 && <SubtitleList
          key={talk.slug}
          ref={transcriptRef}
          rootRef={scrollBoxRef}
          sentences={sentences}
          translations={streamedTranslations}
          translationActive={translationActive}
          currentIdx={position.currentIdx}
          scale={settings.fontScale}
          hideZh={settings.hideZh}
          marks={marks}
          onSeek={handleSeek}
          onWord={handleWord}
          onPrefetch={handlePrefetch}
          onExplain={handleExplainSentence}
          onRowsRendered={invalidateWords}
        />}
      </main>
      {view === 'text' && <div className="player-dock safe-bottom">
        {!following && settings.autoScroll && !finished && (
          <button className="player-follow" onClick={() => followAt(getSubtitleTime() + subtitleOffset)}>回到当前句</button>
        )}
        {finished && (
          <button className="player-finish" onClick={() => setShowWords(true)}>听完了 · 清点本集生词</button>
        )}
        {scrubber}
        {transport}
      </div>}

      {publisherHint && <PodcastImportSheet
        open
        onClose={() => setPublisherHint(null)}
        initialPublisherCandidate={publisherHint}
      />}

      {/* 播放设置 */}
      <Sheet open={showSettings} onOpenChange={o => setShowSettings(o)}>
        <SheetContent side="bottom" className="app-sheet">
          <SheetTitle className="app-sheet-title">播放设置</SheetTitle>
          <div className="app-sheet-body no-scrollbar vertical-scroll">
            <div className="group">
              <SettingRow label="单句循环">
                <Segmented kind="choice" size="sm" label="单句循环" value={String(p.loop)} options={LOOPS}
                  onChange={v => p.setLoop(Number(v) as LoopMode)} />
              </SettingRow>
              <div className="group-row is-stacked">
                <p className="group-row-label">播放速度</p>
                <Segmented kind="choice" size="sm" label="播放速度" className="is-wide" value={String(settings.rate)}
                  options={RATES.map(r => [String(r), r.toFixed(1)] as const)}
                  onChange={v => updateSettings({ rate: Number(v) })} />
              </div>
            </div>

            <h3 className="group-title">字幕</h3>
            <div className="group">
              <SettingRow label="显示中文译文" note="中文为机器翻译，可能有误">
                <Switch checked={!settings.hideZh} onCheckedChange={v => updateSettings({ hideZh: !v })} />
              </SettingRow>
              <SettingRow label="标出六级词" note="粉底是在学的词，虚线是没学过的六级新词">
                <Switch checked={settings.markWords} onCheckedChange={v => updateSettings({ markWords: v })} />
              </SettingRow>
              <SettingRow label="跟随朗读滚动">
                <Switch checked={settings.autoScroll} onCheckedChange={v => {
                  updateSettings({ autoScroll: v })
                  if (v) followAt(getSubtitleTime() + subtitleOffset)
                }} />
              </SettingRow>
              <SettingRow label="字号">
                <div className="stepper">
                  <button aria-label="缩小字号"
                    onClick={() => updateSettings({ fontScale: Math.max(0.8, +(settings.fontScale - 0.1).toFixed(1)) })}>
                    <MinusIcon />
                  </button>
                  <span>{Math.round(settings.fontScale * 100)}%</span>
                  <button aria-label="放大字号"
                    onClick={() => updateSettings({ fontScale: Math.min(1.4, +(settings.fontScale + 0.1).toFixed(1)) })}>
                    <PlusIcon />
                  </button>
                </div>
              </SettingRow>
              <div className="group-row is-stacked">
                <div className="flex w-full items-center justify-between">
                  <p className="group-row-label">字幕偏移</p>
                  <button className="row-button" onClick={() => p.setSubtitleOffset(0)} aria-label="字幕偏移归零">
                    {subtitleOffset > 0 ? '+' : ''}{subtitleOffset.toFixed(2)}s
                  </button>
                </div>
                <Slider
                  className="player-offset"
                  min={-0.5}
                  max={0.5}
                  step={0.05}
                  value={[subtitleOffset]}
                  onValueChange={v => p.setSubtitleOffset(+v[0].toFixed(2))}
                  aria-label="字幕偏移"
                />
                <p className="group-row-sub">蓝牙耳机有 0.1~0.3 秒输出延迟。觉得字幕比声音快就往右调，点数值归零</p>
              </div>
            </div>

            <h3 className="group-title">音频</h3>
            <div className="group">
              <SettingRow
                label="音质"
                note={talk?.youtubeId
                  ? (p.quality === 'high' ? '128 kbps AAC · 更清晰' : '48 kbps AAC · 省流量起播快')
                  : (p.quality === 'high' ? '128 kbps · 更清晰' : '72 kbps · 起播更快')}
              >
                <Segmented kind="choice" size="sm" label="音质" value={p.quality}
                  options={[['standard', '标准'], ['high', '高']] as const}
                  onChange={v => { updateSettings({ audioQuality: v }); p.setQuality(v) }} />
              </SettingRow>
              {!showYoutubeEmbed && (
                <div className="group-row is-stacked">
                  <OfflineControl slug={slug} quality={p.quality} url={talk?.audioUrls?.[p.quality]} />
                </div>
              )}
            </div>

            {talk?.sourceUrl && (
              <a className="app-sheet-link" href={talk.sourceUrl} target="_blank" rel="noreferrer">
                查看节目原文 <ExternalLinkIcon />
              </a>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {dict && <DictPanel target={dict} onClose={() => setDict(null)} />}
      {sentenceTarget && <SentenceAiSheet target={sentenceTarget} onClose={() => setSentenceTarget(null)} />}
      {showWords && talk && <EpisodeWords talk={talk} onClose={() => setShowWords(false)} />}
    </div>
  )
}
