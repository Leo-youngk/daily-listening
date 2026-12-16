/** Public YouTube metadata and subtitles. A playable iframe is not evidence of a transcript. */
import { alignCaptionTranslations as alignZhToEn } from './caption-alignment'
import { fetchPublisherTranscript, transcriptUrlFromDescription } from './publisher-transcript'
import { parseSrtOrVtt } from './transcript-parser'

export interface YoutubeSentence {
  i: number
  start: number
  end: number
  en: string
  zh: string
}

export interface YoutubeImportPayload {
  videoId: string
  title: string
  author: string
  duration: number
  cover: string
  sourceUrl: string
  /** 可选：若成功提取到无加密音频直链则优先直连音频，否则客户端自动启用 YouTube IFrame 同步播放 */
  audioUrl: string
  sentences: YoutubeSentence[]
  hasCaptions: boolean
  /** True when only part of the timed transcript was available. Do not cache as complete. */
  transcriptPartial?: boolean
  captionSource?: 'track' | 'panel' | 'publisher'
  captionIssue?: 'no_english' | 'unavailable' | 'busy' | 'partial'
}

const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/

export function extractYoutubeVideoId(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (YT_ID_RE.test(trimmed)) return trimmed

  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    const u = new URL(normalized)
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '')
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0] ?? ''
      return YT_ID_RE.test(id) ? id : null
    }
    if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
      const v = u.searchParams.get('v')
      if (v && YT_ID_RE.test(v)) return v
      const parts = u.pathname.split('/').filter(Boolean)
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        return YT_ID_RE.test(parts[1]) ? parts[1] : null
      }
    }
  } catch {
    // ignore invalid URL
  }
  return null
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim()
}

interface RawCue {
  start: number
  end: number
  text: string
}

function parseJson3Cues(data: {
  events?: Array<{
    tStartMs?: number
    dDurationMs?: number
    segs?: Array<{ utf8?: string }>
  }>
}): RawCue[] {
  const cues: RawCue[] = []
  for (const ev of data.events ?? []) {
    if (typeof ev.tStartMs !== 'number' || !Array.isArray(ev.segs)) continue
    const text = ev.segs.map(s => s.utf8 ?? '').join('').replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim()
    if (!text || /^\[.*\]$/.test(text)) continue
    const start = ev.tStartMs / 1000
    const end = start + Math.max(0.4, (ev.dDurationMs ?? 2500) / 1000)
    cues.push({ start, end, text })
  }
  return cues
}

function parseXmlCues(xml: string): RawCue[] {
  const cues: RawCue[] = []
  // srv3 times are milliseconds. <s> boundaries do not imply word boundaries.
  for (const [, attrs, body] of xml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi)) {
    const ms = Number(/\bt=["'](\d+)["']/.exec(attrs)?.[1])
    const dur = Number(/\bd=["'](\d+)["']/.exec(attrs)?.[1] ?? 2500)
    const text = decodeHtmlEntities(body.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
    if (Number.isFinite(ms) && text) cues.push({ start: ms / 1000, end: (ms + Math.max(400, dur)) / 1000, text })
  }
  if (cues.length) return cues
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1]
    const startM = /\bstart="([\d.]+)"/i.exec(attrs)
    const durM = /\bdur="([\d.]+)"/i.exec(attrs)
    const text = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '))
    if (!startM || !text) continue
    const start = Number(startM[1])
    const dur = durM ? Number(durM[1]) : 2.5
    if (Number.isFinite(start)) {
      cues.push({ start, end: start + Math.max(0.4, Number.isFinite(dur) ? dur : 2.5), text })
    }
  }
  return cues
}

/** 将碎片化的 YouTube 自动字幕合并成自然可读的完整句子，避免每 2 秒断行影响精听与 AI 拆解 */
function mergeCuesIntoSentences(cues: RawCue[]): RawCue[] {
  if (!cues.length) return []
  const merged: RawCue[] = []
  let current: RawCue | null = null

  for (const cue of cues) {
    if (!current) {
      current = { ...cue }
      continue
    }
    const gap = cue.start - current.end
    const combinedLen = current.text.length + 1 + cue.text.length
    const endsSentence = /[.!?]["'”’)]?$/.test(current.text)
    const tooLong = combinedLen > 140 || (cue.end - current.start) > 12

    if (endsSentence || gap > 1.4 || tooLong) {
      merged.push(current)
      current = { ...cue }
    } else {
      current.text = `${current.text} ${cue.text}`.replace(/\s+/g, ' ').trim()
      current.end = Math.max(current.end, cue.end)
    }
  }
  if (current) merged.push(current)
  return merged
}

function readTrack(text: string): RawCue[] {
  const body = text.trim()
  if (body.startsWith('{')) return parseJson3Cues(JSON.parse(body))
  if (body.startsWith('WEBVTT')) return parseSrtOrVtt(body).map(({ start, end, en }) => ({ start, end, text: en }))
  if (body.startsWith('<')) return parseXmlCues(body)
  return []
}

async function fetchCaptionTrack(baseUrl: string, signal: AbortSignal, tlang?: string): Promise<RawCue[]> {
  try {
    const u = new URL(baseUrl)
    if (u.protocol !== 'https:' || u.username || u.password || u.port ||
      !/^(?:[a-z0-9-]+\.)*youtube\.com$/.test(u.hostname) || u.pathname !== '/api/timedtext') return []
    u.searchParams.set('fmt', 'json3')
    if (tlang) u.searchParams.set('tlang', tlang)
    // Some tracks expose only their original XML. Keep the signed URL byte-for-byte intact.
    const urls = !tlang && u.href !== baseUrl ? [u.href, baseUrl] : [u.href]
    for (const url of urls) {
      if (signal.aborted) break
      const res = await fetch(url, { signal, redirect: 'error' })
      if (!res.ok) {
        await res.body?.cancel()
        if (res.status === 400) continue
        return []
      }
      const body = await res.text()
      try {
        const rows = readTrack(body).filter(row => row.start >= 0 && row.end > row.start && Number.isFinite(row.end))
        if (rows.length) return rows.sort((a, b) => a.start - b.start)
      } catch { /* malformed JSON3: try the native format */ }
    }
  } catch { /* next candidate or public transcript panel */ }
  return []
}

interface CaptionTrack {
  languageCode?: string
  kind?: string
  baseUrl?: string
}

export interface PlayerResponseShape {
  videoDetails?: {
    title?: string
    author?: string
    lengthSeconds?: string
    shortDescription?: string
    thumbnail?: { thumbnails?: Array<{ url?: string; width?: number }> }
  }
  streamingData?: {
    adaptiveFormats?: Array<{
      url?: string
      mimeType?: string
      bitrate?: number
      itag?: number
    }>
  }
  playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] }
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: CaptionTrack[]
    }
  }
}

function captionTracks(player: PlayerResponseShape | null): CaptionTrack[] {
  return player?.captions?.playerCaptionsTracklistRenderer?.captionTracks
    ?? player?.playerCaptionsTracklistRenderer?.captionTracks ?? []
}

function englishTracks(player: PlayerResponseShape | null): CaptionTrack[] {
  return captionTracks(player).filter(t => t.baseUrl && /^en(?:[-_]|$)/i.test(t.languageCode ?? ''))
    .sort((a, b) => Number(a.kind === 'asr') - Number(b.kind === 'asr'))
}

async function fetchInnerTubePlayer(videoId: string, signal: AbortSignal): Promise<PlayerResponseShape | null> {
  // One anonymous metadata request. Do not rotate clients on an upstream refusal.
  const response = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14; US) gzip' },
    body: JSON.stringify({
      videoId, context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34, hl: 'en', gl: 'US' } },
    }),
    signal,
  })
  if (response.ok) return await response.json() as PlayerResponseShape
  await response.body?.cancel()
  return null
}

async function fetchWatchPageCaptions(videoId: string, signal: AbortSignal): Promise<PlayerResponseShape | null> {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal,
    })
    if (!res.ok) return null
    const html = await res.text()
    const marker = /\bytInitialPlayerResponse(?:["']\])?\s*=\s*(?=\{)/.exec(html)
    if (!marker) return null
    const slice = html.slice(marker.index + marker[0].length)
    let depth = 0
    let inStr = false
    let escaped = false
    let end = -1
    for (let i = 0; i < Math.min(slice.length, 2_000_000); i++) {
      const ch = slice[i]
      if (inStr) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inStr = false
      } else {
        if (ch === '"') inStr = true
        else if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          if (depth === 0) {
            end = i + 1
            break
          }
        }
      }
    }
    if (end > 0) {
      return JSON.parse(slice.slice(0, end)) as PlayerResponseShape
    }
  } catch {
    // ignore fallback errors
  }
  return null
}

export async function fetchYoutubeEpisode(videoId: string, clientSignal?: AbortSignal): Promise<YoutubeImportPayload> {
  const sourceUrl = `https://www.youtube.com/watch?v=${videoId}`
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(12_000), ...(clientSignal ? [clientSignal] : [])])
  const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(9_000)])
  const metadata = fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(sourceUrl)}&format=json`, {
    signal: metadataSignal,
  }).then(r => r.ok ? r.json() as Promise<{ title?: string; author_name?: string; thumbnail_url?: string }> : null)
    .catch(() => null)
  // Race *usable* tracks, not metadata. A fast response without English must not mask
  // another source, and a slow oEmbed response must not block an already usable episode.
  const players: PlayerResponseShape[] = []
  const byTrack = new Map<string, Promise<YoutubeImportPayload>>()
  const attempt = async (source: Promise<PlayerResponseShape | null>) => {
    const player = await source
    if (player) players.push(player)
    const urls = englishTracks(player).slice(0, 3).map(t => t.baseUrl)
    if (!urls.length) throw new Error('No English track')
    const key = JSON.stringify(urls)
    if (!byTrack.has(key)) byTrack.set(key, buildYoutubeEpisode(videoId, player, null, signal))
    const result = await byTrack.get(key)!
    if (!result.hasCaptions) throw new Error('Empty English track')
    if (!player?.videoDetails?.title) {
      const extra = await metadata
      if (extra?.title) result.title = extra.title
      if (extra?.author_name) result.author = extra.author_name
    }
    return result
  }
  const sources = [fetchInnerTubePlayer(videoId, metadataSignal), fetchWatchPageCaptions(videoId, metadataSignal)]
  const direct = Promise.any(sources.map(attempt))
  // When a publisher offers its own timed English transcript, don't make a
  // 3-hour interview wait on browser rendering. Prefer the fine-grained native
  // timing when already available. The issuer and each timestamp are checked.
  const publisher = Promise.any(sources.map(async source => {
    const details = (await source)?.videoDetails
    if (!details?.shortDescription || !transcriptUrlFromDescription(details.shortDescription)
      || !(Number(details.lengthSeconds) > 0)) throw new Error('No publisher track')
    return details
  })).then(async details => {
    const duration = Number(details.lengthSeconds)
    const rows = await fetchPublisherTranscript(details.shortDescription!, videoId, duration, AbortSignal.any([
      stop.signal, AbortSignal.timeout(10_000), ...(clientSignal ? [clientSignal] : []),
    ]))
    if (!rows.length) throw new Error('No timed publisher transcript')
    const info = await buildYoutubeEpisode(videoId, { videoDetails: details })
    const result: YoutubeImportPayload = { ...info, sentences: rows, hasCaptions: true, captionSource: 'publisher' }
    return Promise.race([direct.catch(() => result), new Promise<YoutubeImportPayload>(resolve => setTimeout(() => resolve(result), 400))])
  })
  try {
    return await Promise.any([direct, publisher])
  } catch {
    clientSignal?.throwIfAborted()
    const details = players.find(p => p.videoDetails?.title)?.videoDetails
    const payload = await buildYoutubeEpisode(videoId, { videoDetails: details }, details ? null : await metadata)
    payload.captionIssue = !byTrack.size && players.some(p => captionTracks(p).length) ? 'no_english' : 'unavailable'
    return payload
  } finally {
    stop.abort()
  }
}

export async function buildYoutubeEpisode(
  videoId: string,
  playerData: PlayerResponseShape | null,
  oembed?: { title?: string; author_name?: string; thumbnail_url?: string } | null,
  signal: AbortSignal = AbortSignal.timeout(8_000),
): Promise<YoutubeImportPayload> {
  const sourceUrl = `https://www.youtube.com/watch?v=${videoId}`
  const title = playerData?.videoDetails?.title || oembed?.title || `YouTube Video (${videoId})`
  const author = playerData?.videoDetails?.author || oembed?.author_name || 'YouTube'
  const duration = Number(playerData?.videoDetails?.lengthSeconds || 0) || 0
  const cover = oembed?.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`

  // 提取最佳无加密音频直链（优先 m4a / mp4 itag 140 兼容性最好，其次 webm）
  const audioFormats = (playerData?.streamingData?.adaptiveFormats ?? [])
    .filter(f => f.url && f.mimeType?.startsWith('audio/'))
    .sort((a, b) => {
      const aMp4 = a.mimeType?.includes('audio/mp4') ? 1 : 0
      const bMp4 = b.mimeType?.includes('audio/mp4') ? 1 : 0
      if (aMp4 !== bMp4) return bMp4 - aMp4
      return (b.bitrate ?? 0) - (a.bitrate ?? 0)
    })
  const audioUrl = audioFormats[0]?.url ?? ''

  const tracks = captionTracks(playerData)
  const zhTrack = tracks.find(t => /^(?:zh-Hans|zh-CN)$/i.test(t.languageCode ?? '') && t.baseUrl)
    ?? tracks.find(t => /^zh(?:[-_]|$)/i.test(t.languageCode ?? '') && t.baseUrl)
  let sentences: YoutubeSentence[] = []
  const candidates = englishTracks(playerData).slice(0, 3)
  for (const enTrack of candidates) {
    if (signal.aborted) break
    const stopZh = new AbortController()
    const zhSignal = AbortSignal.any([signal, stopZh.signal])
    const chinese = zhTrack?.baseUrl
      ? fetchCaptionTrack(zhTrack.baseUrl, zhSignal)
      : fetchCaptionTrack(enTrack.baseUrl!, zhSignal, 'zh-Hans')
    const enRaw = await fetchCaptionTrack(enTrack.baseUrl!, signal)
    // A hanging automatic translation must never hold the English track hostage.
    // Missing Chinese is already filled by the streaming translation queue.
    const zhRaw = enRaw.length ? await Promise.race([
      chinese, new Promise<RawCue[]>(resolve => setTimeout(() => resolve([]), 300)),
    ]) : []
    stopZh.abort()
    if (enRaw.length) {
      sentences = alignZhToEn(mergeCuesIntoSentences(enRaw), zhRaw.filter(cue => /\p{Script=Han}/u.test(cue.text)))
      break
    }
  }

  const finalDuration = duration || (sentences.length ? Math.round(sentences[sentences.length - 1].end) : 0)

  return {
    videoId,
    title,
    author,
    duration: finalDuration,
    cover,
    sourceUrl,
    audioUrl,
    sentences,
    hasCaptions: sentences.length > 0,
    captionSource: sentences.length ? 'track' : undefined,
  }
}

/** YouTube's native transcript panel exposes cue times even when timedtext is blocked. */
export function parseYoutubeTranscriptDom(body: string, duration: number): YoutubeSentence[] {
  const marker = body.indexOf('Search transcript')
  if (marker < 0) return []
  const rows = body.slice(marker + 'Search transcript'.length).split('\n').map(s => s.trim()).filter(Boolean)
  const cues: RawCue[] = []
  let current: RawCue | null = null
  for (const row of rows) {
    if (/^\d{1,2}(?::\d{2}){1,2}$/.test(row)) {
      const start = row.split(':').reduce((n, part) => n * 60 + Number(part), 0)
      if (current && start < current.start) break
      if (current?.text) { current.end = start; cues.push(current) }
      current = { start, end: duration || start + 3, text: '' }
    } else if (current) {
      // The accessibility timestamp repeats the visible timestamp in words.
      if (/^[\d\s,:and]*(?:hours?|minutes?|seconds?)[\d\s,:andhoursminutec]*$/i.test(row)) continue
      if (/^(?:English(?: \(auto-generated\))?|Sync to video time|Show transcript|Subscribe|Subscribed|Share|Download|Clip|Show more)$/i.test(row)) break
      if (/^Chapter \d+:/i.test(row)) continue
      current.text += (current.text ? ' ' : '') + row
    }
  }
  if (current?.text) cues.push(current)
  return alignZhToEn(mergeCuesIntoSentences(cues.filter(c => c.text && c.end > c.start)), [])
}

export function parseYoutubeTranscriptRows(rows: Array<[string, string]>, duration: number): YoutubeSentence[] {
  const cues: RawCue[] = []
  for (const [time, value] of rows) {
    if (!/^\d{1,2}(?::\d{2}){1,2}$/.test(time)) continue
    const text = value.replace(/\s+/g, ' ').trim()
    if (!text) continue
    const start = time.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0)
    if (duration && start >= duration) continue
    const previous = cues.at(-1)
    if (previous && start <= previous.start) continue
    if (previous) previous.end = start
    cues.push({ start, end: Math.min(duration || Infinity, start + 6), text })
  }
  return alignZhToEn(mergeCuesIntoSentences(cues), [])
}
