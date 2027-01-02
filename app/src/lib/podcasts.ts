import type { RemoteAsrCursor } from './podcast-audio'
/**
 * 外部播客站内搜索、RSS/链接解析、本地音频导入与 IndexedDB 持久化。
 * 所有外部音频均通过同源 /api/podcasts/audio-proxy 流式转发，彻底规避浏览器 CORS 限制并支持 Range 拖动。
 */
import { db, notifyCustomEpisodes } from './db'
import type { CustomEpisodeRecord, SubtitleTranslationRecord } from './db'
import { organizeEpisodes } from './playlists'
import { loadProgress, loadSettings } from './storage'
import { translationScheduler } from './translation-scheduler'
import { forgetEngineEpisode, registerWithEngine } from './engine-client'
import {
  computeSourceRevision,
  DEFAULT_TARGET_LANG,
  deleteEpisodeTranslations,
  hashSourceText,
  hydrateEpisodeTranslations,
  isEpisodeTombstoned,
  isValidTranslationText,
  unmarkEpisodeDeleted,
} from './translation-store'
import type { Keyword, ManifestItem, Sentence, TalkData } from './types'

export type { PodcastSearchResult } from './podcast-directory'
import { searchPodcastDirectory } from './podcast-directory'
import type { PodcastSearchResult } from './podcast-directory'

export interface PodcastFeedEpisode {
  id: string
  title: string
  date: string
  duration: number
  audioUrl: string
  cover: string
  description: string
  transcriptUrl?: string
}

export interface PodcastFeedResult {
  show: {
    title: string
    author: string
    artwork: string
    description: string
    feedUrl: string
  }
  episodes: PodcastFeedEpisode[]
}

export interface YoutubeImportResult {
  videoId: string
  title: string
  author: string
  duration: number
  cover: string
  sourceUrl: string
  audioUrl: string
  sentences: Sentence[]
  hasCaptions: boolean
  transcriptPartial?: boolean
  captionSource?: CustomEpisodeRecord['captionSource']
  captionIssue?: 'no_english' | 'unavailable' | 'busy' | 'partial'
}

export type YoutubeSearchFailureCode = 'no_results' | 'rate_limited' | 'network_error' | 'parse_error' | 'invalid_query'

export class YoutubeSearchClientError extends Error {
  readonly code: YoutubeSearchFailureCode
  constructor(code: YoutubeSearchFailureCode, message: string) {
    super(message)
    this.name = 'YoutubeSearchClientError'
    this.code = code
  }
}

const blobUrlCache = new Map<string, string>()

export function isYoutubeUrl(raw: string): boolean {
  const s = raw.trim()
  return /(?:youtube\.com\/(?:watch|shorts|embed|live)|youtu\.be\/)/i.test(s)
}

export function proxyAudioUrl(rawUrl: string): string {
  return `/api/podcasts/audio-proxy?url=${encodeURIComponent(rawUrl)}`
}

const searchCache = new Map<string, { results: PodcastSearchResult[]; expiresAt: number }>()

export async function searchPodcasts(query: string, signal?: AbortSignal): Promise<PodcastSearchResult[]> {
  signal?.throwIfAborted()
  const clean = query.trim().slice(0, 100)
  if (!clean) return []
  const key = clean.toLowerCase()
  const cached = searchCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.results

  let results: PodcastSearchResult[]
  try {
    const response = await fetch(`/api/podcasts/search?q=${encodeURIComponent(clean)}`, {
      signal: AbortSignal.any([AbortSignal.timeout(7000), ...(signal ? [signal] : [])]),
    })
    if (!response.ok) throw new Error('播客搜索暂时不可用')
    const payload = await response.json() as { results?: PodcastSearchResult[] }
    if (!Array.isArray(payload.results)) throw new Error('播客搜索结果无效')
    results = payload.results
  } catch {
    signal?.throwIfAborted()
    try {
      results = await searchPodcastDirectory(clean, signal, 12000)
    } catch {
      signal?.throwIfAborted()
      throw new Error('暂时无法连接播客目录，请稍后重试')
    }
  }
  signal?.throwIfAborted()
  if (results.length) {
    searchCache.set(key, { results, expiresAt: Date.now() + 10 * 60_000 })
    if (searchCache.size > 50) searchCache.delete(searchCache.keys().next().value!)
  }
  return results
}

export async function fetchPodcastFeed(url: string, signal?: AbortSignal): Promise<PodcastFeedResult> {
  const res = await fetch(`/api/podcasts/feed?url=${encodeURIComponent(url)}`, {
    signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '解析播客链接失败' })) as { error?: string }
    throw new Error(err.error || '解析播客链接失败')
  }
  return res.json() as Promise<PodcastFeedResult>
}

export type { YoutubeSearchResult } from '../../functions/_lib/youtube-search'
export async function searchYoutubeVideos(query: string, signal?: AbortSignal) {
  const response = await fetch(`/api/youtube/search?q=${encodeURIComponent(query.trim())}`, { signal })
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as { error?: string; code?: YoutubeSearchFailureCode }
    const code: YoutubeSearchFailureCode = data.code
      ?? (response.status === 429 ? 'rate_limited' : response.status === 400 ? 'invalid_query' : 'network_error')
    throw new YoutubeSearchClientError(code, data.error || 'YouTube 搜索失败，请重试')
  }
  const data = await response.json() as { results?: import('../../functions/_lib/youtube-search').YoutubeSearchResult[] }
  return data.results ?? []
}

export async function fetchYoutubeVideo(url: string, signal?: AbortSignal, repair = false): Promise<YoutubeImportResult> {
  const res = await fetch(`/api/youtube/import?url=${encodeURIComponent(url.trim())}${repair ? '&repair=1' : ''}`, { signal })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '解析 YouTube 链接失败' })) as { error?: string }
    throw new Error(err.error || '解析 YouTube 链接失败')
  }
  return res.json() as Promise<YoutubeImportResult>
}

export function youtubeAudioUrl(videoId: string, quality: 'standard' | 'high' = 'standard'): string {
  return `/api/youtube/audio?v=${encodeURIComponent(videoId)}&q=${quality}`
}

function resolvePlayableUrl(ep: CustomEpisodeRecord): string {
  if (ep.localAudioBlob) {
    let url = blobUrlCache.get(ep.slug)
    if (!url) {
      url = URL.createObjectURL(ep.localAudioBlob)
      blobUrlCache.set(ep.slug, url)
    }
    return url
  }
  if (ep.youtubeId) {
    return youtubeAudioUrl(ep.youtubeId, 'standard')
  }
  return proxyAudioUrl(ep.audioUrl)
}

export function customEpisodeToManifestItem(ep: CustomEpisodeRecord): ManifestItem {
  const playable = resolvePlayableUrl(ep)
  const audioUrls = ep.youtubeId && !ep.localAudioBlob
    ? {
      standard: youtubeAudioUrl(ep.youtubeId, 'standard'),
      high: youtubeAudioUrl(ep.youtubeId, 'high'),
    }
    : {
      standard: playable,
      high: playable,
    }
  return {
    slug: ep.slug,
    title: ep.title,
    speaker: ep.speaker || ep.show || 'Imported Podcast',
    show: ep.show || '我的导入',
    category: 'imported',
    date: ep.date || new Date(ep.addedAt).toISOString().slice(0, 10),
    duration: ep.duration || 0,
    cover: ep.cover || '',
    audioUrls,
    zhSource: 'mt',
    cet6: ep.keywords.length,
    hard: 0,
    isCustom: true,
    originalAudioUrl: ep.audioUrl || undefined,
    hasTranscript: ep.sentences.length > 0,
    transcriptPartial: ep.transcriptPartial,
    asrCoveredSec: ep.asrCoveredSec,
    asrEnabled: ep.asrEnabled,
    canCheckPublishedTranscript: Boolean(ep.transcriptUrl || (ep.feedUrl && ep.feedUrl !== ep.audioUrl)),
    timestampsUnaligned: ep.timestampsUnaligned,
    youtubeId: ep.youtubeId,
    captionSource: ep.captionSource,
    engineId: ep.engineId,
    engineRev: ep.engineRev,
  }
}

export async function listCustomEpisodes(): Promise<CustomEpisodeRecord[]> {
  if (typeof indexedDB === 'undefined') return []
  return db.customEpisodes.orderBy('addedAt').reverse().toArray()
}

/** Only reuse publisher-declared transcripts for the exact imported enclosure. */
export async function findPublishedEpisodeTranscript(episode: CustomEpisodeRecord, signal: AbortSignal): Promise<string | undefined> {
  if (episode.transcriptUrl) return episode.transcriptUrl
  if (!episode.feedUrl || !episode.audioUrl || episode.feedUrl === episode.audioUrl) return
  const feed = await fetchPodcastFeed(episode.feedUrl, signal)
  return feed.episodes.find(item => item.audioUrl.trim() === episode.audioUrl.trim())?.transcriptUrl
}

export async function getCustomEpisode(slug: string): Promise<CustomEpisodeRecord | undefined> {
  return db.customEpisodes.get(slug)
}

export async function enablePodcastAsr(slug: string): Promise<void> {
  await db.transaction('rw', db.customEpisodes, async () => {
    const episode = await db.customEpisodes.get(slug)
    if (episode && !episode.youtubeId && !isEpisodeTombstoned(slug)) {
      await db.customEpisodes.update(slug, { asrEnabled: true })
    }
  })
}

export async function loadCustomEpisodeTalk(slug: string): Promise<TalkData | null> {
  const ep = await db.customEpisodes.get(slug)
  if (!ep) return null
  const manifestItem = customEpisodeToManifestItem(ep)
  let sentences = ep.sentences
  if (sentences.length) {
    try {
      const { translations } = await hydrateEpisodeTranslations(slug, sentences)
      if (translations.size) {
        sentences = sentences.map(sentence => {
          const cached = translations.get(sentence.i)
          return cached && cached !== sentence.zh ? { ...sentence, zh: cached } : sentence
        })
      }
    } catch {
      // Never block opening the episode if IndexedDB translation lookup fails
    }
  }
  return {
    ...manifestItem,
    sentences,
    keywords: ep.keywords,
    lemmas: {},
    sourceUrl: ep.feedUrl,
  }
}


function primeCaptionTranslation(record: CustomEpisodeRecord) {
  if (!record.sentences.length || !record.sentences.some(sentence => !isValidTranslationText(sentence.zh))) return
  const settings = loadSettings()
  if (settings.hideZh) return
  translationScheduler.ensureEpisode({
    episodeId: record.slug,
    title: record.title,
    sentences: record.sentences,
    currentTime: loadProgress()[record.slug]?.pos ?? 0,
    playbackRate: settings.rate,
    hideZh: false,
    cacheable: Boolean(record.youtubeId || record.audioUrl),
    isCustom: true,
    activate: false,
  })
}

/** Keep a complete transcript or a farther-reaching partial when a retry exposes fewer cues. */
function shouldUseYoutubeCaptions(
  incoming: Sentence[], partial: boolean | undefined, existing?: CustomEpisodeRecord,
): boolean {
  if (!incoming.length) return false
  if (!existing?.sentences.length || !partial) return true
  if (!existing.transcriptPartial) return false
  return incoming[0].start <= existing.sentences[0].start &&
    incoming.at(-1)!.end >= existing.sentences.at(-1)!.end &&
    incoming.length >= existing.sentences.length
}

async function saveImport(record: CustomEpisodeRecord, playlistId?: string): Promise<CustomEpisodeRecord> {
  const tables = playlistId ? [db.customEpisodes, db.playlists] : [db.customEpisodes]
  return db.transaction('rw', tables, async () => {
    if (record.youtubeId) {
      // A concurrent caption refresh may have saved better data while this
      // import was reading translations or adding the video to a playlist.
      const latest = await db.customEpisodes.get(record.slug)
      if (latest && !shouldUseYoutubeCaptions(record.sentences, record.transcriptPartial, latest)) {
        record = { ...record, duration: record.duration || latest.duration, sentences: latest.sentences, transcriptPartial: latest.transcriptPartial,
          captionSource: latest.captionSource, sourceRevision: latest.sourceRevision }
      }
    }
    await db.customEpisodes.put(record)
    if (playlistId) await organizeEpisodes([record.slug], new Map([[playlistId, true]]))
    return record
  })
}

export async function importYoutubeEpisode(video: YoutubeImportResult, playlistId?: string): Promise<CustomEpisodeRecord> {
  const now = Date.now()
  const slug = `yt_${video.videoId}`
  unmarkEpisodeDeleted(slug)
  const existing = await db.customEpisodes.get(slug)
  const acceptCaptions = shouldUseYoutubeCaptions(video.sentences, video.transcriptPartial, existing)
  const translatedByKey = new Map<string, string>()
  const translatedByHash = new Map<string, string>()
  for (const sentence of existing?.sentences ?? []) {
    if (isValidTranslationText(sentence.zh)) {
      const key = JSON.stringify([sentence.start, sentence.en])
      if (!translatedByKey.has(key)) translatedByKey.set(key, sentence.zh.trim())
      const h = hashSourceText(sentence.en)
      if (!translatedByHash.has(h)) translatedByHash.set(h, sentence.zh.trim())
    }
  }

  let hydrated = new Map<number, string>()
  if (acceptCaptions) {
    try {
      const res = await hydrateEpisodeTranslations(slug, video.sentences)
      hydrated = res.translations
    } catch {
      hydrated = new Map()
    }
  }

  const mergedSentences = acceptCaptions
    ? video.sentences.map(sentence => {
      const zh = isValidTranslationText(sentence.zh)
        ? sentence.zh.trim()
        : hydrated.get(sentence.i)
          || translatedByKey.get(JSON.stringify([sentence.start, sentence.en]))
          || translatedByHash.get(hashSourceText(sentence.en))
          || ''
      return { ...sentence, zh }
    })
    : []

  const record: CustomEpisodeRecord = {
    slug,
    title: video.title.trim() || `YouTube (${video.videoId})`,
    show: `YouTube · ${video.author}`,
    speaker: video.author || 'YouTube',
    date: existing?.date || new Date(now).toISOString().slice(0, 10),
    duration: video.duration || existing?.duration || 0,
    cover: video.cover || `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
    audioUrl: video.audioUrl || '',
    youtubeId: video.videoId,
    captionSource: acceptCaptions ? video.captionSource : undefined,
    feedUrl: video.sourceUrl,
    sentences: mergedSentences,
    keywords: existing?.keywords ?? [],
    transcriptPartial: acceptCaptions ? video.transcriptPartial : undefined,
    sourceRevision: computeSourceRevision(mergedSentences),
    addedAt: existing?.addedAt ?? now,
    updatedAt: now,
  }
  const saved = await saveImport(record, playlistId)
  notifyCustomEpisodes()
  void startBackgroundProcessing(saved.slug)
  return saved
}

/**
 * Hand the episode to the cloud engine (captions, gaps, whole-episode translation).
 * Falls back to the in-app path only if the engine cannot be reached.
 */
export async function startBackgroundProcessing(slug: string): Promise<boolean> {
  const position = loadProgress()[slug]?.pos ?? 0
  if (await registerWithEngine(slug, position)) return true
  const record = await db.customEpisodes.get(slug)
  if (!record) return false
  if (record.youtubeId && !record.sentences.length) void refreshYoutubeEpisodeCaptions(slug).catch(() => {})
  else primeCaptionTranslation(record)
  return false
}

/** Refresh captions on an already imported YouTube entry without routing it to audio ASR. */
const pendingCaptions = new Map<string, Promise<CustomEpisodeRecord>>()
export function refreshYoutubeEpisodeCaptions(slug: string, repair = false): Promise<CustomEpisodeRecord> {
  const existing = pendingCaptions.get(slug)
  if (existing) return existing
  const job: Promise<CustomEpisodeRecord> = loadYoutubeCaptions(slug, (): boolean => pendingCaptions.get(slug) === job, repair).finally(() => {
    if (pendingCaptions.get(slug) === job) pendingCaptions.delete(slug)
  })
  pendingCaptions.set(slug, job)
  return job
}

async function loadYoutubeCaptions(slug: string, isCurrent: () => boolean, repair: boolean): Promise<CustomEpisodeRecord> {
  const existing = await getCustomEpisode(slug)
  if (!existing?.youtubeId) throw new Error('未找到 YouTube 视频记录')
  const video = await fetchYoutubeVideo(`https://www.youtube.com/watch?v=${existing.youtubeId}`, undefined, repair || Boolean(existing.transcriptPartial))
  if (!isCurrent()) throw new Error('这期节目已移除')
  if (!video.sentences.length) {
    const reason = {
      no_english: '本次只找到其他语言的字幕，未找到英文轨道。',
      busy: '字幕服务暂时繁忙，请稍后重试。',
      partial: '视频只加载了部分字幕，未覆盖原有文稿，请稍后重试。',
      unavailable: '暂时无法读取英文字幕，视频仍可播放，请稍后重试。',
    }
    throw new Error(reason[video.captionIssue ?? 'unavailable'])
  }
  if (video.videoId !== existing.youtubeId) throw new Error('视频标识与原记录不一致')
  // Automatic refresh is not a new import. Preserve the record and any playlists,
  // and never recreate an episode the user removed while the network was pending.
  const updated = await saveCustomEpisodeTranscript(slug, video.sentences, [], video.transcriptPartial, {
    captionSource: video.captionSource, youtubeId: video.videoId, isCurrent,
  })
  if (!updated || isEpisodeTombstoned(slug)) throw new Error('这期节目已移除')
  return updated
}

export async function importRemoteEpisode(input: {
  title: string
  show: string
  speaker?: string
  date?: string
  duration?: number
  cover?: string
  audioUrl: string
  feedUrl?: string
  transcriptUrl?: string
  description?: string
}, playlistId?: string): Promise<CustomEpisodeRecord> {
  const now = Date.now()
  // Deduplicate by exact audioUrl if already imported
  const all = await db.customEpisodes.toArray()
  const existing = all.find(item => item.audioUrl && item.audioUrl === input.audioUrl)
  if (existing) {
    if (input.transcriptUrl && !existing.transcriptUrl) {
      const updated = { ...existing, transcriptUrl: input.transcriptUrl, updatedAt: now }
      await saveImport(updated, playlistId)
      notifyCustomEpisodes()
      return updated
    }
    if (playlistId) await organizeEpisodes([existing.slug], new Map([[playlistId, true]]))
    if (!existing.engineId) void startBackgroundProcessing(existing.slug)
    return existing
  }

  const slug = `custom_${now}_${Math.random().toString(36).slice(2, 6)}`
  unmarkEpisodeDeleted(slug)
  const record: CustomEpisodeRecord = {
    slug,
    title: input.title.trim() || 'Imported Episode',
    show: input.show.trim() || '我的导入',
    speaker: (input.speaker || input.show || '').trim(),
    date: input.date || new Date(now).toISOString().slice(0, 10),
    duration: input.duration || 0,
    cover: input.cover || '',
    audioUrl: input.audioUrl.trim(),
    feedUrl: input.feedUrl,
    transcriptUrl: input.transcriptUrl,
    description: input.description,
    sentences: [],
    keywords: [],
    addedAt: now,
    updatedAt: now,
  }
  await saveImport(record, playlistId)
  notifyCustomEpisodes()
  void startBackgroundProcessing(slug)
  return record
}

export async function importLocalAudioEpisode(file: File, playlistId?: string): Promise<CustomEpisodeRecord> {
  const now = Date.now()
  const title = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || '本地音频'
  const slug = `local_${now}_${Math.random().toString(36).slice(2, 6)}`
  unmarkEpisodeDeleted(slug)
  const record: CustomEpisodeRecord = {
    slug,
    title,
    show: '本地音频',
    speaker: '本地导入',
    date: new Date(now).toISOString().slice(0, 10),
    duration: 0,
    cover: '',
    audioUrl: '',
    localAudioBlob: file,
    localAudioMime: file.type || 'audio/mpeg',
    sentences: [],
    keywords: [],
    addedAt: now,
    updatedAt: now,
  }
  await saveImport(record, playlistId)
  notifyCustomEpisodes()
  return record
}

export interface SaveTranscriptExtra {
  youtubeId?: string
  isCurrent?: () => boolean
  captionSource?: CustomEpisodeRecord['captionSource']
  timestampsUnaligned?: boolean
  asrCoveredSec?: number
  asrRemoteCursor?: RemoteAsrCursor | null
}

/**
 * Atomically merge transcript updates inside a Dexie transaction without clobbering
 * newer per-sentence translations, localAudioBlob, or resurrecting deleted episodes.
 */
export async function saveCustomEpisodeTranscript(
  slug: string,
  sentences: Sentence[],
  keywords: Keyword[],
  transcriptPartial?: boolean,
  extra?: SaveTranscriptExtra,
): Promise<CustomEpisodeRecord | undefined> {
  if (isEpisodeTombstoned(slug)) return
  let savedRecord: CustomEpisodeRecord | undefined

  await db.transaction('rw', [db.customEpisodes, db.subtitleTranslations], async () => {
    if (isEpisodeTombstoned(slug)) return
    const existing = await db.customEpisodes.get(slug)
    if (!existing || (extra?.isCurrent && !extra.isCurrent())) return
    if (existing.engineRev) {
      // The background engine owns this episode's captions; a late in-app result must not replace them.
      savedRecord = existing
      return
    }
    if (extra?.youtubeId && extra.youtubeId !== existing.youtubeId) return
    if (extra?.captionSource === 'asr' && existing.captionSource === 'asr'
      && (existing.asrCoveredSec ?? 0) > (extra.asrCoveredSec ?? 0)) {
      // A late request from another tab may not overwrite a newer checkpoint.
      savedRecord = existing
      return
    }
    if (extra?.captionSource === 'rss' && existing.sentences.length && !existing.timestampsUnaligned) {
      const existingEnd = existing.asrCoveredSec ?? existing.sentences.at(-1)!.end
      const candidateEnd = extra.asrCoveredSec ?? sentences.at(-1)?.end ?? 0
      if (extra.timestampsUnaligned || (transcriptPartial &&
        (existing.captionSource === 'asr' || !existing.transcriptPartial || candidateEnd <= existingEnd))) {
        // Untimed or incomplete publisher text cannot safely replace timed speech
        // recognition and its resume cursor. A complete matching track still can.
        savedRecord = existing
        return
      }
    }
    if (extra?.youtubeId && !shouldUseYoutubeCaptions(sentences, transcriptPartial, existing)) {
      // A successful retry can return a shorter prefix; preserve the useful cues.
      savedRecord = existing
      return
    }

    const existingRows = await db.subtitleTranslations
      .where('[episodeId+targetLanguage]')
      .equals([slug, DEFAULT_TARGET_LANG])
      .toArray()

    const byId = new Map<number, SubtitleTranslationRecord>()
    const byHash = new Map<string, SubtitleTranslationRecord>()
    for (const row of existingRows) {
      if (!isValidTranslationText(row.translation)) continue
      byId.set(row.sentenceId, row)
      const prev = byHash.get(row.sourceTextHash)
      if (!prev || row.updatedAt >= prev.updatedAt) byHash.set(row.sourceTextHash, row)
    }

    const existingZhByHash = new Map<string, string>()
    for (const old of existing.sentences) {
      if (isValidTranslationText(old.zh)) {
        existingZhByHash.set(hashSourceText(old.en), old.zh.trim())
      }
    }

    const now = Date.now()
    const sourceRevision = computeSourceRevision(sentences)
    const toPutTranslations: SubtitleTranslationRecord[] = []

    const mergedSentences = sentences.map(sentence => {
      const hash = hashSourceText(sentence.en)
      const directRow = byId.get(sentence.i)
      const matchedRow = (directRow && directRow.sourceTextHash === hash) ? directRow : byHash.get(hash)

      // Never allow an empty or older incoming zh to clobber a valid stored translation.
      if (isValidTranslationText(sentence.zh)) {
        const cleanZh = sentence.zh.trim()
        if (!matchedRow || matchedRow.updatedAt <= now) {
          toPutTranslations.push({
            episodeId: slug,
            sentenceId: sentence.i,
            sourceTextHash: hash,
            sourceRevision,
            targetLanguage: DEFAULT_TARGET_LANG,
            translation: cleanZh,
            provider: matchedRow?.provider || 'imported',
            model: matchedRow?.model || 'imported',
            promptVersion: matchedRow?.promptVersion || 'v2',
            updatedAt: now,
          })
        }
        return { ...sentence, zh: cleanZh }
      }

      const preserved = matchedRow?.translation || existingZhByHash.get(hash) || ''
      return preserved ? { ...sentence, zh: preserved } : sentence
    })

    if (toPutTranslations.length) {
      await db.subtitleTranslations.bulkPut(toPutTranslations)
    }

    const lastEnd = mergedSentences.length ? mergedSentences[mergedSentences.length - 1].end : existing.duration
    const mergedKeywords = keywords.length ? keywords : existing.keywords
    const nextRecord: CustomEpisodeRecord = {
      ...existing,
      duration: existing.duration > 0 ? existing.duration : Math.round(lastEnd),
      sentences: mergedSentences,
      keywords: mergedKeywords,
      transcriptPartial,
      timestampsUnaligned: extra?.timestampsUnaligned ?? existing.timestampsUnaligned,
      captionSource: extra?.captionSource ?? existing.captionSource,
      asrCoveredSec: extra?.asrCoveredSec ?? existing.asrCoveredSec,
      asrRemoteCursor: extra?.asrRemoteCursor === null ? undefined : extra?.asrRemoteCursor ?? existing.asrRemoteCursor,
      sourceRevision,
      updatedAt: now,
    }
    await db.customEpisodes.put(nextRecord)
    savedRecord = nextRecord
  })

  if (savedRecord) {
    notifyCustomEpisodes()
  }
  return savedRecord
}

export async function deleteCustomEpisode(slug: string): Promise<void> {
  pendingCaptions.delete(slug)
  const existing = await db.customEpisodes.get(slug)
  if (existing) forgetEngineEpisode(existing)
  translationScheduler.cancelEpisode(slug)
  const url = blobUrlCache.get(slug)
  if (url) {
    URL.revokeObjectURL(url)
    blobUrlCache.delete(slug)
  }
  await deleteEpisodeTranslations(slug)
  await db.transaction('rw', db.customEpisodes, db.playlists, async () => {
    await db.playlists.where('slugs').equals(slug).modify(list => {
      list.slugs = list.slugs.filter(s => s !== slug)
      list.updatedAt = Date.now()
    })
    await db.customEpisodes.delete(slug)
  })
  notifyCustomEpisodes()
}
