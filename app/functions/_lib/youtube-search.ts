/**
 * YouTube search provider abstraction & result normalizer.
 * Separates transport/parsing failures from genuine empty results so the API layer
 * can return accurate error codes and never poison Edge Cache with empty/failed responses.
 */
export interface YoutubeSearchResult {
  videoId: string
  title: string
  author: string
  duration: number
  cover: string
  url: string
}

export type YoutubeSearchErrorCode = 'no_results' | 'rate_limited' | 'network_error' | 'parse_error'

export class YoutubeSearchError extends Error {
  readonly code: YoutubeSearchErrorCode
  readonly status: number
  readonly retryAfterSec?: number

  constructor(code: YoutubeSearchErrorCode, message: string, status = 502, retryAfterSec?: number) {
    super(message)
    this.name = 'YoutubeSearchError'
    this.code = code
    this.status = status
    this.retryAfterSec = retryAfterSec
  }
}

export interface YoutubeSearchProvider {
  readonly name: string
  search: (query: string, signal?: AbortSignal) => Promise<YoutubeSearchResult[]>
}

type JsonRecord = Record<string, unknown>
function record(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}
function text(value: unknown): string {
  const obj = record(value)
  if (typeof obj.simpleText === 'string') return obj.simpleText
  if (typeof obj.content === 'string') return obj.content
  return Array.isArray(obj.runs) ? obj.runs.map(run => record(run).text ?? '').join('') : ''
}
function duration(value: string): number {
  if (!/^\d+(?::\d{2}){1,2}$/.test(value)) return 0
  return value.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
}

export function extractYoutubePageJson(html: string, name: string): unknown {
  const expression = new RegExp(`(?:var\\s+)?${name}\\s*=\\s*`)
  const match = expression.exec(html)
  if (!match) return null
  const start = match.index + match[0].length
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const c = html[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') quoted = false
    } else if (c === '"') {
      quoted = true
    } else if (c === '{') {
      depth++
    } else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

export function parseYoutubeSearch(data: unknown): YoutubeSearchResult[] {
  const results = new Map<string, YoutubeSearchResult>()
  function walk(value: unknown, depth = 0) {
    if (depth > 35 || results.size >= 20) return
    if (Array.isArray(value)) {
      for (const row of value) walk(row, depth + 1)
      return
    }
    const obj = record(value)
    // Sponsored cards, shelves and channels are not directly importable videos.
    if (obj.adSlotRenderer || obj.promotedSparklesWebRenderer || obj.promotedVideoRenderer) return
    const video = record(obj.videoRenderer)
    if (typeof video.videoId === 'string' && /^[\w-]{11}$/.test(video.videoId)) {
      const title = text(video.title)
      const seconds = duration(text(video.lengthText))
      if (title && seconds > 0) {
        results.set(video.videoId, {
          videoId: video.videoId,
          title,
          author: text(video.ownerText) || text(video.longBylineText) || text(video.shortBylineText),
          duration: seconds,
          cover: `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
          url: `https://www.youtube.com/watch?v=${video.videoId}`,
        })
      }
      return
    }
    for (const child of Object.values(obj)) walk(child, depth + 1)
  }
  const contents = record(data).contents
  walk(contents ?? data)
  return [...results.values()]
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header.trim())
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(300, Math.ceil(seconds)) : undefined
}

export const youtubeHtmlSearchProvider: YoutubeSearchProvider = {
  name: 'youtube-web-html',
  async search(query: string, signal?: AbortSignal): Promise<YoutubeSearchResult[]> {
    const url = new URL('https://www.youtube.com/results')
    url.searchParams.set('search_query', query.trim().slice(0, 160))
    url.searchParams.set('sp', 'EgIQAQ==') // videos only
    url.searchParams.set('hl', 'en')

    let response: Response
    try {
      const fetchSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000)
      response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: fetchSignal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new YoutubeSearchError('network_error', '连接 YouTube 超时或网络异常，请稍后重试', 502)
    }

    if (response.status === 429) {
      throw new YoutubeSearchError(
        'rate_limited',
        'YouTube 搜索触发频控，请稍后再试',
        429,
        parseRetryAfter(response.headers.get('retry-after')) ?? 15,
      )
    }
    if (!response.ok) {
      throw new YoutubeSearchError('network_error', `YouTube 搜索服务返回 HTTP ${response.status}，请稍后重试`, 502)
    }

    const html = await response.text()
    if (/sorry\/index|unusual traffic|consent\.youtube\.com/i.test(html) && !html.includes('ytInitialData')) {
      throw new YoutubeSearchError('rate_limited', 'YouTube 搜索暂时受限，可直接粘贴视频链接导入', 429, 30)
    }

    const data = extractYoutubePageJson(html, 'ytInitialData')
    if (!data) {
      throw new YoutubeSearchError('parse_error', 'YouTube 搜索结果解析失败，可直接粘贴视频链接导入', 502)
    }
    return parseYoutubeSearch(data)
  },
}

export async function searchYoutubeVideos(
  query: string,
  options?: { signal?: AbortSignal; provider?: YoutubeSearchProvider },
): Promise<YoutubeSearchResult[]> {
  const provider = options?.provider ?? youtubeHtmlSearchProvider
  return provider.search(query, options?.signal)
}
