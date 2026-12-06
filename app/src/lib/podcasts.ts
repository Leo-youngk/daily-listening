/**
 * 外部播客站内搜索、RSS/链接解析、本地音频导入与 IndexedDB 持久化。
 * 所有外部音频均通过同源 /api/podcasts/audio-proxy 流式转发，彻底规避浏览器 CORS 限制并支持 Range 拖动。
 */
import { db, notifyCustomEpisodes } from './db'
import type { CustomEpisodeRecord } from './db'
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
    const data = await response.json().catch(() => ({})) as { error?: string }
    throw new Error(data.error || 'YouTube 搜索失败，请重试')
  }
  const data = await response.json() as { results?: import('../../functions/_lib/youtube-search').YoutubeSearchResult[] }
  return data.results ?? []
}

export async function fetchYoutubeVideo(url: string, signal?: AbortSignal): Promise<YoutubeImportResult> {
  const res = await fetch(`/api/youtube/import?url=${encodeURIComponent(url.trim())}`, { signal })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '解析 YouTube 链接失败' })) as { error?: string }
    throw new Error(err.error || '解析 YouTube 链接失败')
  }
  return res.json() as Promise<YoutubeImportResult>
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
    return `youtube://${ep.youtubeId}`
  }
  return proxyAudioUrl(ep.audioUrl)
}

export function customEpisodeToManifestItem(ep: CustomEpisodeRecord): ManifestItem {
  const playable = resolvePlayableUrl(ep)
  return {
    slug: ep.slug,
    title: ep.title,
    speaker: ep.speaker || ep.show || 'Imported Podcast',
    show: ep.show || '我的导入',
    category: 'imported',
    date: ep.date || new Date(ep.addedAt).toISOString().slice(0, 10),
    duration: ep.duration || 0,
    cover: ep.cover || '',
    audioUrls: {
      standard: playable,
      high: playable,
    },
    zhSource: 'mt',
    cet6: ep.keywords.length,
    hard: 0,
    isCustom: true,
    originalAudioUrl: ep.audioUrl || undefined,
    hasTranscript: ep.sentences.length > 0,
    transcriptPartial: ep.transcriptPartial,
    youtubeId: ep.youtubeId,
  }
}

export async function listCustomEpisodes(): Promise<CustomEpisodeRecord[]> {
  if (typeof indexedDB === 'undefined') return []
  return db.customEpisodes.orderBy('addedAt').reverse().toArray()
}

export async function getCustomEpisode(slug: string): Promise<CustomEpisodeRecord | undefined> {
  return db.customEpisodes.get(slug)
}

export async function loadCustomEpisodeTalk(slug: string): Promise<TalkData | null> {
  const ep = await db.customEpisodes.get(slug)
  if (!ep) return null
  const manifestItem = customEpisodeToManifestItem(ep)
  return {
    ...manifestItem,
    sentences: ep.sentences,
    keywords: ep.keywords,
    lemmas: {},
    sourceUrl: ep.feedUrl,
  }
}

export async function importYoutubeEpisode(video: YoutubeImportResult): Promise<CustomEpisodeRecord> {
  const now = Date.now()
  const slug = `yt_${video.videoId}`
  const existing = await db.customEpisodes.get(slug)
  const translated = new Map<string, string>()
  for (const sentence of existing?.sentences ?? []) {
    const key = JSON.stringify([sentence.start, sentence.en])
    if (sentence.zh?.trim() && !translated.has(key)) translated.set(key, sentence.zh)
  }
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
    feedUrl: video.sourceUrl,
    sentences: video.sentences.length ? video.sentences.map(sentence => ({
      ...sentence,
      zh: sentence.zh?.trim() ? sentence.zh : translated.get(JSON.stringify([sentence.start, sentence.en])) || '',
    })) : (existing?.sentences ?? []),
    keywords: existing?.keywords ?? [],
    transcriptPartial: video.sentences.length ? undefined : existing?.transcriptPartial,
    addedAt: existing?.addedAt ?? now,
    updatedAt: now,
  }
  await db.customEpisodes.put(record)
  notifyCustomEpisodes()
  return record
}

/** Refresh captions on an already imported YouTube entry without routing it to audio ASR. */
export async function refreshYoutubeEpisodeCaptions(slug: string): Promise<CustomEpisodeRecord> {
  const existing = await getCustomEpisode(slug)
  if (!existing?.youtubeId) throw new Error('未找到 YouTube 视频记录')
  const video = await fetchYoutubeVideo(`https://www.youtube.com/watch?v=${existing.youtubeId}`)
  if (!video.sentences.length) throw new Error('暂时未能获取此视频的字幕，请稍后重试')
  return importYoutubeEpisode(video)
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
  description?: string
}): Promise<CustomEpisodeRecord> {
  const now = Date.now()
  // Deduplicate by exact audioUrl if already imported
  const all = await db.customEpisodes.toArray()
  const existing = all.find(item => item.audioUrl && item.audioUrl === input.audioUrl)
  if (existing) return existing

  const slug = `custom_${now}_${Math.random().toString(36).slice(2, 6)}`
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
    description: input.description,
    sentences: [],
    keywords: [],
    addedAt: now,
    updatedAt: now,
  }
  await db.customEpisodes.put(record)
  notifyCustomEpisodes()
  return record
}

export async function importLocalAudioEpisode(file: File): Promise<CustomEpisodeRecord> {
  const now = Date.now()
  const title = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || '本地音频'
  const slug = `local_${now}_${Math.random().toString(36).slice(2, 6)}`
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
  await db.customEpisodes.put(record)
  notifyCustomEpisodes()
  return record
}

export async function saveCustomEpisodeTranscript(
  slug: string,
  sentences: Sentence[],
  keywords: Keyword[],
  transcriptPartial?: boolean,
): Promise<void> {
  const existing = await db.customEpisodes.get(slug)
  if (!existing) return
  const lastEnd = sentences.length ? sentences[sentences.length - 1].end : existing.duration
  await db.customEpisodes.put({
    ...existing,
    duration: existing.duration > 0 ? existing.duration : Math.round(lastEnd),
    sentences,
    keywords,
    transcriptPartial,
    updatedAt: Date.now(),
  })
  notifyCustomEpisodes()
}

export async function deleteCustomEpisode(slug: string): Promise<void> {
  const url = blobUrlCache.get(slug)
  if (url) {
    URL.revokeObjectURL(url)
    blobUrlCache.delete(slug)
  }
  await db.customEpisodes.delete(slug)
  notifyCustomEpisodes()
}
