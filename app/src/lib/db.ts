import type { RemoteAsrCursor } from './podcast-audio'
/**
 * 背词数据存 IndexedDB（Dexie）。
 *
 * 为什么不放 localStorage：复习日志按每天 100 次算一年 3~4 万条，localStorage 的 5MB
 * 一年左右就顶满；而且 localStorage 每次读写都要整块解析 JSON。
 * 收听进度、收藏、设置这些小而有界的数据仍在 localStorage（lib/storage.ts）。
 */
import Dexie from 'dexie'
import type { EntityTable } from 'dexie'

/** 用户亲自遇到过的语境：查词、本集清点时记下的那一句（复习时优先当例句用） */
export interface CardContext {
  slug: string
  /** 句子下标 */
  i: number
  en: string
  zh?: string
  start: number
  end: number
  /** 目标词在句中的词下标（tokenizeSentence） */
  w?: number
  /** 查词接口给出的本句义 */
  meaning?: string
}

export type CardStatus = 'learning' | 'known'

export interface CardRecord {
  /** 主键：六级词原形，或查词得到的词组（"play out"） */
  term: string
  kind: 'word' | 'phrase'
  /** 在六级词表里 */
  inBook: boolean
  /** learning = FSRS 调度中；known = 标熟，不再安排复习 */
  status: CardStatus
  // —— FSRS 卡片状态（ts-fsrs Card，日期存毫秒数便于建索引）——
  due: number
  stability: number
  difficulty: number
  elapsed_days: number
  scheduled_days: number
  learning_steps: number
  reps: number
  lapses: number
  state: number
  last_review?: number
  /** 卡片背面主释义：本句义优先，其次词表简明释义 */
  meaning: string
  phonetic?: string
  contexts: CardContext[]
  addedAt: number
  updatedAt: number
}

export interface ReviewRecord {
  id?: number
  term: string
  /** 1 忘了 2 模糊 3 记得 4 简单 */
  rating: number
  at: number
  state: number
  due: number
  stability: number
  difficulty: number
  elapsed_days: number
  scheduled_days: number
}

export interface BookRecord {
  id: string
  title: string
  author: string
  format: 'epub' | 'txt' | 'md' | 'sample'
  cover?: string
  coverAccent: string
  chapterCount: number
  wordCount: number
  currentChapter: number
  /** 当前章阅读滚动比例 0..1 */
  chapterProgress: number
  /** 整书综合阅读进度 0..100 */
  progressPct: number
  addedAt: number
  updatedAt: number
}

export interface BookChapterRecord {
  bookId: string
  index: number
  title: string
  /** 已切分好的自然段，按需渲染与分句 */
  paragraphs: string[]
  wordCount: number
}

export interface SentenceClauseNote {
  part: string
  role: string
  explain: string
}

export interface SentenceNoteRecord {
  id?: number
  sourceType: 'book' | 'podcast'
  sourceId: string
  sourceTitle: string
  chapterIndex?: number
  paragraphIndex?: number
  sentence: string
  translation: string
  backbone: string
  clauses: SentenceClauseNote[]
  keyPhrases: { phrase: string; meaning: string }[]
  nuance: string
  userNote?: string
  createdAt: number
  updatedAt: number
}

export interface CustomEpisodeRecord {
  slug: string
  title: string
  show: string
  speaker: string
  date: string
  duration: number
  cover: string
  /** 远程音频直链（播放时走同源 /api/podcasts/audio-proxy 防 CORS） */
  audioUrl: string
  /** 若为导入的 YouTube 视频，保存 11 位视频 ID，支持内嵌视频同步播放与原生字幕精听 */
  youtubeId?: string
  captionSource?: 'track' | 'panel' | 'publisher' | 'rss' | 'asr'
  /** 若为本地上传的音频文件，直接持久化 Blob */
  localAudioBlob?: Blob
  localAudioMime?: string
  feedUrl?: string
  /** RSS 官方字幕链接（podcast:transcript） */
  transcriptUrl?: string
  description?: string
  sentences: { i: number; start: number; end: number; en: string; zh: string; cid?: string }[]
  keywords: { term: string; def: string }[]
  transcriptPartial?: boolean
  /** ASR 无法提供真实时间戳时标记为未对齐，避免伪造精确时间轴 */
  timestampsUnaligned?: boolean
  /** 分段转写已覆盖到的音频秒数（支持断点续传） */
  asrCoveredSec?: number
  asrRemoteCursor?: RemoteAsrCursor
  /** User opted into automatic continuation for this episode. */
  asrEnabled?: boolean
  sourceRevision?: string
  /** Background engine identity (yt_<id> / pod_<hash>) once registered. */
  engineId?: string
  /** Last engine caption revision and translation cursor applied locally. */
  engineRev?: string
  engineSeq?: number
  /** Last known engine progress, shown before the first sync after reopening. */
  engineProgress?: import('../../shared/engine-protocol').EngineProgress
  addedAt: number
  updatedAt: number
}

/** A list owns references, never copies of transcripts, playback state or media. */
export interface Playlist {
  id: string
  title: string
  slugs: string[]
  updatedAt: number
}

export interface SubtitleTranslationRecord {
  episodeId: string
  sentenceId: number
  sourceTextHash: string
  sourceRevision: string
  targetLanguage: string
  translation: string
  provider: string
  model: string
  promptVersion: string
  updatedAt: number
}

export interface AiCacheRecord {
  key: string
  value: unknown
  expiresAt: number
}

class AppDB extends Dexie {
  cards!: EntityTable<CardRecord, 'term'>
  reviews!: EntityTable<ReviewRecord, 'id'>
  books!: EntityTable<BookRecord, 'id'>
  bookChapters!: Dexie.Table<BookChapterRecord, [string, number]>
  notes!: EntityTable<SentenceNoteRecord, 'id'>
  customEpisodes!: EntityTable<CustomEpisodeRecord, 'slug'>
  playlists!: EntityTable<Playlist, 'id'>
  aiCache!: EntityTable<AiCacheRecord, 'key'>
  subtitleTranslations!: Dexie.Table<SubtitleTranslationRecord, [string, number, string]>

  constructor() {
    super('daily-listening')
    this.version(1).stores({
      cards: 'term, status, due, addedAt',
      reviews: '++id, term, at',
    })
    this.version(2).stores({
      cards: 'term, status, due, addedAt',
      reviews: '++id, term, at',
      books: 'id, updatedAt, addedAt',
      bookChapters: '[bookId+index], bookId',
      notes: '++id, sourceType, sourceId, createdAt',
      customEpisodes: 'slug, addedAt, date',
      aiCache: 'key, expiresAt',
    })
    this.version(3).stores({
      cards: 'term, status, due, addedAt',
      reviews: '++id, term, at',
      books: 'id, updatedAt, addedAt',
      bookChapters: '[bookId+index], bookId',
      notes: '++id, sourceType, sourceId, createdAt',
      customEpisodes: 'slug, addedAt, date',
      aiCache: 'key, expiresAt',
      subtitleTranslations: '[episodeId+sentenceId+targetLanguage], episodeId, [episodeId+targetLanguage], updatedAt',
    })
    // Additive only. No rewrite of existing episodes or media blobs.
    this.version(4).stores({ playlists: 'id, updatedAt, *slugs' })
  }
}

export const db = new AppDB()

export const CARDS_EVENT = 'dtl-cards'
export const BOOKS_EVENT = 'dtl-books'
export const NOTES_EVENT = 'dtl-notes'
export const EPISODES_EVENT = 'dtl-custom-episodes'

export type CardChangeDelta =
  | { type: 'upsert'; card: CardRecord }
  | { type: 'delete'; term: string }
  | { type: 'reload' }

/** 卡片变更广播：支持 O(1) 增量补丁，避免每次标熟/加词全表扫 IndexedDB */
export function notifyCards(delta?: CardChangeDelta) {
  window.dispatchEvent(new CustomEvent<CardChangeDelta>(CARDS_EVENT, { detail: delta ?? { type: 'reload' } }))
}

export function notifyBooks() {
  window.dispatchEvent(new CustomEvent(BOOKS_EVENT))
}

export function notifyNotes() {
  window.dispatchEvent(new CustomEvent(NOTES_EVENT))
}

export function notifyCustomEpisodes() {
  window.dispatchEvent(new CustomEvent(EPISODES_EVENT))
}
