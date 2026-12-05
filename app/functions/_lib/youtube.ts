/**
 * 纯 Web 标准 YouTube 视频解析模块（零 Node 依赖，同时兼容 Express 预览与 Cloudflare Pages Functions）：
 * - 参考 GitHub 开源项目 youtubei.js / youtube-transcript 的 InnerTube ANDROID/WEB 解析模式
 * - 提取标题、频道、时长、高清封面、可选直链音频，以及原生英/中双语字幕（json3 / timedtext XML）
 * - 使用官方 oEmbed 作为 100% 可用的元数据兜底，配合前端 YouTube IFrame 同步播放引擎确保任何链接必能导入学习
 */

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

async function fetchCaptionTrack(baseUrl: string, tlang?: string): Promise<RawCue[]> {
  try {
    const u = new URL(baseUrl)
    u.searchParams.set('fmt', 'json3')
    if (tlang) u.searchParams.set('tlang', tlang)
    const res = await fetch(u.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return []
    const text = await res.text()
    if (!text.trim()) return []
    if (text.trim().startsWith('{')) {
      return parseJson3Cues(JSON.parse(text))
    }
    return parseXmlCues(text)
  } catch {
    return []
  }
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
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: CaptionTrack[]
    }
  }
}

async function fetchInnerTubePlayer(videoId: string): Promise<PlayerResponseShape | null> {
  // 依次尝试 ANDROID / IOS / ANDROID_TESTSUITE InnerTube 客户端（GitHub youtubei.js / yt-dlp 常用策略）
  const clients = [
    {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 34,
      hl: 'en',
      gl: 'US',
      ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14; US) gzip',
    },
    {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      hl: 'en',
      gl: 'US',
      ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
    },
    {
      clientName: 'ANDROID_TESTSUITE',
      clientVersion: '1.9',
      androidSdkVersion: 30,
      hl: 'en',
      gl: 'US',
      ua: 'com.google.android.youtube/1.9 (Linux; U; Android 11) gzip',
    },
  ]

  let fallbackMeta: PlayerResponseShape | null = null
  for (const client of clients) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.ua,
        },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: client.clientName,
              clientVersion: client.clientVersion,
              androidSdkVersion: client.androidSdkVersion,
              hl: client.hl,
              gl: client.gl,
            },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: AbortSignal.timeout(8_000),
      })
      if (!res.ok) continue
      const data = await res.json() as PlayerResponseShape
      const hasCaptions = Boolean(data?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length)
      if (hasCaptions || data?.streamingData?.adaptiveFormats?.length) {
        return {
          videoDetails: data.videoDetails ?? fallbackMeta?.videoDetails,
          streamingData: data.streamingData,
          captions: data.captions,
        }
      }
      if (data?.videoDetails?.title && !fallbackMeta) {
        fallbackMeta = data
      }
    } catch {
      // try next client
    }
  }
  return fallbackMeta
}

async function fetchWatchPageCaptions(videoId: string): Promise<PlayerResponseShape | null> {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return null
    const html = await res.text()
    const marker = 'ytInitialPlayerResponse = '
    const idx = html.indexOf(marker)
    if (idx < 0) return null
    const slice = html.slice(idx + marker.length)
    let depth = 0
    let inStr = false
    let escaped = false
    let end = -1
    for (let i = 0; i < Math.min(slice.length, 600_000); i++) {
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

function alignZhToEn(enList: RawCue[], zhList: RawCue[]): YoutubeSentence[] {
  return enList.map((en, idx) => {
    let zh = ''
    if (zhList.length) {
      const overlapping = zhList.filter(z => z.start < en.end - 0.1 && z.end > en.start + 0.1)
      if (overlapping.length) {
        zh = overlapping.map(z => z.text).join('').replace(/\s+/g, ' ').trim()
      }
    }
    return {
      i: idx,
      start: Number(en.start.toFixed(2)),
      end: Number(en.end.toFixed(2)),
      en: en.text,
      zh,
    }
  })
}

export async function fetchYoutubeEpisode(videoId: string): Promise<YoutubeImportPayload> {
  const sourceUrl = `https://www.youtube.com/watch?v=${videoId}`

  // 并行拉取 oEmbed（100% 稳定元数据）与 InnerTube（流媒体 + 字幕轨）
  const [oembed, innerTube] = await Promise.all([
    fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(sourceUrl)}&format=json`, {
      signal: AbortSignal.timeout(6_000),
    })
      .then(r => (r.ok ? r.json() as Promise<{ title?: string; author_name?: string; thumbnail_url?: string }> : null))
      .catch(() => null),
    fetchInnerTubePlayer(videoId),
  ])

  let playerData = innerTube
  const hasTracks = Boolean(playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length)
  if (!hasTracks) {
    const webData = await fetchWatchPageCaptions(videoId)
    if (webData) {
      playerData = {
        videoDetails: playerData?.videoDetails ?? webData.videoDetails,
        streamingData: playerData?.streamingData ?? webData.streamingData,
        captions: webData.captions ?? playerData?.captions,
      }
    }
  }

  return buildYoutubeEpisode(videoId, playerData, oembed)
}

export async function buildYoutubeEpisode(
  videoId: string,
  playerData: PlayerResponseShape | null,
  oembed?: { title?: string; author_name?: string; thumbnail_url?: string } | null,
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

  // 提取英文及中文双语字幕
  const tracks = playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
  const enTrack =
    tracks.find(t => t.languageCode === 'en' && t.kind !== 'asr' && t.baseUrl)
    ?? tracks.find(t => t.languageCode?.startsWith('en') && t.kind !== 'asr' && t.baseUrl)
    ?? tracks.find(t => t.languageCode?.startsWith('en') && t.baseUrl)
    ?? tracks.find(t => Boolean(t.baseUrl))

  const zhTrack =
    tracks.find(t => (t.languageCode === 'zh-Hans' || t.languageCode === 'zh-CN') && t.baseUrl)
    ?? tracks.find(t => t.languageCode?.startsWith('zh') && t.baseUrl)

  let sentences: YoutubeSentence[] = []
  if (enTrack?.baseUrl) {
    const [enRaw, zhRaw] = await Promise.all([
      fetchCaptionTrack(enTrack.baseUrl),
      zhTrack?.baseUrl
        ? fetchCaptionTrack(zhTrack.baseUrl)
        : fetchCaptionTrack(enTrack.baseUrl, 'zh-Hans'),
    ])
    const mergedEn = mergeCuesIntoSentences(enRaw)
    sentences = alignZhToEn(mergedEn, zhRaw)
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
