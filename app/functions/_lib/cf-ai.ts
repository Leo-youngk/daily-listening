/**
 * Cloudflare Pages Functions 公共运行时工具库（纯 Web API，零 Node 依赖）：
 * - 双引擎 AI：优先使用可选 Secrets `GEMINI_API_KEY`（Gemini REST API），未配置时自动无缝使用 Cloudflare Workers AI (`env.AI`)
 * - SSRF 公共地址校验（拦截内网 IP、localhost、私有域名）
 * - 边缘缓存限流与通用 JSON/SSE 响应封装
 * - 零依赖 RSS / Atom XML 播客源解析器
 */

export interface WorkersAiBinding {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>
}

export interface AssetsBinding {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface CfEnv {
  /** Service binding to the background content engine (app/engine). */
  ENGINE?: { fetch: (request: Request) => Promise<Response> }
  BROWSER?: import('@cloudflare/puppeteer').BrowserWorker
  AI?: WorkersAiBinding
  ASSETS: AssetsBinding
  GEMINI_API_KEY?: string
  GEMINI_MODEL?: string
  LING_API_KEY?: string
  /** Dedicated official credentials; never used by legacy/custom base URLs. */
  LING_OFFICIAL_API_KEY?: string
  LING_OFFICIAL_MODELS?: string
  /** Internal request flag, not a request header or a deploy-time setting. */
  TRANSLATION_FIXED_PROVIDER?: boolean
  TRANSLATION_PROVIDER?: string
  TRANSLATION_API_BASE_URL?: string
  TRANSLATION_MODEL?: string
  TRANSLATION_API_KEY?: string
  TRANSLATION_TIMEOUT_MS?: string
  TRANSLATION_CONCURRENCY?: string
  TRANSLATION_STREAMING?: string
  /** Node preview additionally checks DNS answers at every redirect hop. */
  CHECK_PUBLIC_URL?: (url: URL) => Promise<void>
  CACHE?: Pick<Cache, 'match' | 'put'>
}

export interface CfPagesContext {
  request: Request
  env: CfEnv
  waitUntil: (promise: Promise<unknown>) => void
}

export const CF_TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
export const CF_WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo'
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash'

export function jsonResp(body: unknown, status = 200, cacheSeconds = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
    },
  })
}

export function getEdgeCache(env?: Pick<CfEnv, 'CACHE'>): Pick<Cache, 'match' | 'put'> | null {
  if (env?.CACHE) return env.CACHE
  try {
    const c = (caches as unknown as { default?: Cache }).default
    return c ?? null
  } catch {
    return null
  }
}

export async function overEdgeRateLimit(ip: string, bucketName: string, limit = 30, windowSec = 60): Promise<boolean> {
  const cache = getEdgeCache()
  if (!cache) return false
  const slot = Math.floor(Date.now() / (windowSec * 1000))
  const key = new Request(`https://ratelimit.invalid/${bucketName}/${encodeURIComponent(ip)}/${slot}`)
  const hit = await cache.match(key)
  const used = hit ? Number(await hit.text()) || 0 : 0
  if (used >= limit) return true
  await cache.put(key, new Response(String(used + 1), {
    headers: { 'Cache-Control': `max-age=${windowSec * 2}` },
  }))
  return false
}

function isPrivateHostOrIp(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    h === 'localhost'
    || h.endsWith('.local')
    || h.endsWith('.internal')
    || h.endsWith('.localhost')
    || h === '0.0.0.0'
    || h === '::1'
    || h === '::'
  ) return true

  // IPv4 literal check
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 10 || a === 127 || a === 0 || a >= 224) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }

  // IPv6 private ranges (fc00::/7, fe80::/10, ff00::/8)
  if (h.includes(':')) {
    if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb') || h.startsWith('ff')) {
      return true
    }
    // WHATWG URL serializes even dotted IPv4-mapped addresses into two hex words.
    const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(h)
    if (mapped) {
      const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16)
      return isPrivateHostOrIp(`${hi >>> 8}.${hi & 255}.${lo >>> 8}.${lo & 255}`)
    }
  }
  return false
}

export function assertPublicHttpUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error('无效的链接格式')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http 或 https 链接')
  }
  if (isPrivateHostOrIp(parsed.hostname)) {
    throw new Error('不支持访问内网或受限地址')
  }
  return parsed
}

/** Validate every hop; automatic redirects would bypass the initial address check. */
export async function fetchPublicHttpUrl(rawUrl: string, init: RequestInit = {}, env?: Pick<CfEnv, 'CHECK_PUBLIC_URL'>, maxHops = 5, onValidatedHop?: (url: string) => void): Promise<Response> {
  let url = assertPublicHttpUrl(rawUrl)
  for (let hop = 0; hop <= maxHops; hop++) {
    await env?.CHECK_PUBLIC_URL?.(url)
    onValidatedHop?.(url.toString())
    const response = await fetch(url.toString(), { ...init, redirect: 'manual' })
    const location = response.headers.get('location')
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response
    await response.body?.cancel()
    if (hop === maxHops) throw new Error('链接重定向次数过多')
    url = assertPublicHttpUrl(new URL(location, url).toString())
  }
  throw new Error('链接重定向次数过多')
}

export async function generateGeminiText(
  env: Pick<CfEnv, 'GEMINI_API_KEY' | 'GEMINI_MODEL'>,
  systemPrompt: string,
  userPrompt: string,
  options?: { maxTokens?: number; jsonMode?: boolean; timeoutMs?: number },
): Promise<string> {
  if (!env.GEMINI_API_KEY) return ''
  const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        signal: AbortSignal.timeout(options?.timeoutMs ?? 12_000),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            maxOutputTokens: options?.maxTokens ?? 1200,
            temperature: 0.2,
            ...(options?.jsonMode ? { responseMimeType: 'application/json' } : {}),
          },
        }),
      },
    )
    if (!res.ok) {
      console.warn('Gemini text generation returned HTTP error', res.status)
      return ''
    }
    const data = await res.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
    }
    return data.candidates?.[0]?.content?.parts?.filter(part => !part.thought)
      .map(part => part.text ?? '').join('').trim() ?? ''
  } catch {
    console.warn('Gemini text generation could not complete')
    return ''
  }
}

/** 优先 Gemini，失败后使用 Workers AI。 */
export async function generateAiText(
  env: Pick<CfEnv, 'AI' | 'GEMINI_API_KEY' | 'GEMINI_MODEL'>,
  systemPrompt: string,
  userPrompt: string,
  options?: { maxTokens?: number; jsonMode?: boolean; skipGemini?: boolean },
): Promise<string> {
  const maxTokens = options?.maxTokens ?? 1200
  if (!options?.skipGemini) {
    const text = await generateGeminiText(env, systemPrompt, userPrompt, options)
    if (text) return text
  }

  if (!env.AI) {
    throw new Error('AI 暂不可用，请稍后重试')
  }

  const raw = await env.AI.run(CF_TEXT_MODEL, {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: maxTokens,
    temperature: 0.2,
  }) as { response?: unknown; choices?: Array<{ message?: { content?: string } }> }

  if (typeof raw?.response === 'string') return raw.response
  if (raw?.response && typeof raw.response === 'object') return JSON.stringify(raw.response)
  const choice = raw?.choices?.[0]?.message?.content
  if (typeof choice === 'string') return choice
  return ''
}

export function extractJsonFromText<T>(raw: string): T | null {
  const trimmed = raw.trim()
  const fence = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const objStart = fence.indexOf('{')
  const arrStart = fence.indexOf('[')
  const start = objStart >= 0 && arrStart >= 0 ? Math.min(objStart, arrStart) : Math.max(objStart, arrStart)
  if (start < 0) return null
  const isArr = fence[start] === '['
  const end = fence.lastIndexOf(isArr ? ']' : '}')
  if (end <= start) return null
  try {
    return JSON.parse(fence.slice(start, end + 1)) as T
  } catch {
    return null
  }
}

export interface ParsedSentenceExplanation {
  translation: string
  backbone: string
  clauses: { part: string; role: string; explain: string }[]
  keyPhrases: { phrase: string; meaning: string }[]
  nuance: string
}

export function parseDelimitedExplanation(raw: string): ParsedSentenceExplanation {
  const sections: Record<string, string[]> = {}
  let current = ''
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    const tagMatch = /^\[(TRANSLATION|BACKBONE|CLAUSES|PHRASES|NUANCE)\]\s*(.*)$/i.exec(trimmed)
    if (tagMatch) {
      current = tagMatch[1].toUpperCase()
      sections[current] = sections[current] ?? []
      if (tagMatch[2]) sections[current].push(tagMatch[2].trim())
    } else if (current && trimmed) {
      sections[current].push(trimmed)
    }
  }

  const clauses = (sections.CLAUSES ?? [])
    .map(line => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .map(line => {
      const [part, role, ...rest] = line.split('|').map(s => s.trim())
      return part && role ? { part, role, explain: rest.join(' | ') } : null
    })
    .filter((item): item is { part: string; role: string; explain: string } => Boolean(item))

  const keyPhrases = (sections.PHRASES ?? [])
    .map(line => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .map(line => {
      const [phrase, ...rest] = line.split('|').map(s => s.trim())
      return phrase && rest.length ? { phrase, meaning: rest.join(' | ') } : null
    })
    .filter((item): item is { phrase: string; meaning: string } => Boolean(item))

  return {
    translation: (sections.TRANSLATION ?? []).join(' ').trim() || raw.trim(),
    backbone: (sections.BACKBONE ?? []).join(' ').trim(),
    clauses,
    keyPhrases,
    nuance: (sections.NUANCE ?? []).join('\n').trim(),
  }
}

/* ---------- 零依赖 RSS / Atom 播客解析（适用于 Cloudflare Workers） ---------- */

function stripHtmlAndDecode(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim()
}

function matchTagText(block: string, tagNames: string[]): string {
  for (const tag of tagNames) {
    const escaped = tag.replace(/:/g, ':')
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i')
    const m = re.exec(block)
    if (m && m[1].trim()) return stripHtmlAndDecode(m[1])
  }
  return ''
}

function matchAttr(block: string, tagPattern: string, attrName: string): string {
  const re = new RegExp(`<${tagPattern}\\b[^>]*\\b${attrName}=["']([^"']+)["'][^>]*>`, 'i')
  const m = re.exec(block)
  return m ? stripHtmlAndDecode(m[1]) : ''
}

function parseDurationSec(raw: string): number {
  const s = raw.trim()
  if (!s) return 0
  if (/^\d+$/.test(s)) return Number(s)
  const parts = s.split(':').map(Number)
  if (parts.some(n => !Number.isFinite(n))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return 0
}

function parseIsoDate(raw: string): string {
  if (!raw) return new Date().toISOString().slice(0, 10)
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10)
}

export interface ParsedRssShow {
  show: {
    title: string
    author: string
    artwork: string
    description: string
    feedUrl: string
  }
  episodes: Array<{
    id: string
    title: string
    date: string
    duration: number
    audioUrl: string
    cover: string
    description: string
    transcriptUrl?: string
  }>
}

function matchBestTranscriptUrl(block: string): string | undefined {
  const re = /<podcast:transcript\b([^>]*)\/?>/gi
  let bestUrl: string | undefined
  let bestScore = -1
  let match: RegExpExecArray | null
  while ((match = re.exec(block)) !== null) {
    const attrs = match[1]
    const urlMatch = /\burl=["']([^"']+)["']/i.exec(attrs)
    const url = urlMatch ? stripHtmlAndDecode(urlMatch[1]) : ''
    if (!url || !/^https?:\/\//i.test(url)) continue
    const typeMatch = /\btype=["']([^"']+)["']/i.exec(attrs)
    const mime = (typeMatch?.[1] ?? '').toLowerCase()
    const langMatch = /\blanguage=["']([^"']+)["']/i.exec(attrs)
    const lang = (langMatch?.[1] ?? '').trim().toLowerCase()
    const english = /^en(?:[-_]|$)/.test(lang)
    if (lang && lang !== 'und' && !english) continue
    if (mime.includes('html')) continue // no verified timed HTML parser for arbitrary publishers
    let score = 1
    if (mime.includes('vtt') || /\.vtt(\?|$)/i.test(url)) score = 50
    else if (mime.includes('srt') || mime.includes('subrip') || /\.srt(\?|$)/i.test(url)) score = 45
    else if (mime.includes('json') || /\.json(\?|$)/i.test(url)) score = 40
    else if (mime.includes('text/plain') || /\.txt(\?|$)/i.test(url)) score = 15
    if (english) score += 100
    if (score > bestScore) {
      bestScore = score
      bestUrl = url
    }
  }
  return bestScore > 0 ? bestUrl : undefined
}

export function parseRssOrAtomXml(xml: string, feedUrl: string): ParsedRssShow | null {
  const isAtom = /<feed\b/i.test(xml) && !/<channel\b/i.test(xml)
  const itemTag = isAtom ? 'entry' : 'item'
  const firstItemIdx = xml.search(new RegExp(`<${itemTag}\\b`, 'i'))
  const headerXml = firstItemIdx >= 0 ? xml.slice(0, firstItemIdx) : xml

  const showTitle = matchTagText(headerXml, ['title']) || 'Imported Podcast'
  const showAuthor = matchTagText(headerXml, ['itunes:author', 'author', 'dc:creator', 'name']) || showTitle
  const showDesc = matchTagText(headerXml, ['description', 'subtitle', 'itunes:summary']).slice(0, 320)
  const showArtwork =
    matchAttr(headerXml, 'itunes:image', 'href')
    || matchTagText(headerXml, ['url'])
    || matchAttr(headerXml, 'media:thumbnail', 'url')
    || ''

  const itemRe = new RegExp(`<${itemTag}\\b[^>]*>([\\s\\S]*?)<\\/${itemTag}>`, 'gi')
  const episodes: ParsedRssShow['episodes'] = []
  let m: RegExpExecArray | null
  let idx = 0
  while ((m = itemRe.exec(xml)) !== null && episodes.length < 40) {
    const block = m[1]
    const audioUrl =
      matchAttr(block, 'enclosure', 'url')
      || matchAttr(block, 'media:content', 'url')
      || (isAtom ? matchAttr(block, 'link[^>]*rel=["\']enclosure["\']', 'href') : '')
    if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) continue

    const title = matchTagText(block, ['title']) || `Episode ${idx + 1}`
    const guid = matchTagText(block, ['guid', 'id']) || `${idx}-${audioUrl}`
    const date = parseIsoDate(matchTagText(block, ['pubDate', 'published', 'updated', 'dc:date']))
    const duration = parseDurationSec(matchTagText(block, ['itunes:duration']))
    const cover = matchAttr(block, 'itunes:image', 'href') || matchAttr(block, 'media:thumbnail', 'url') || showArtwork
    const description = matchTagText(block, ['itunes:summary', 'description', 'summary', 'content:encoded']).slice(0, 300)
    const transcriptUrl = matchBestTranscriptUrl(block)

    episodes.push({ id: guid, title, date, duration, audioUrl, cover, description, ...(transcriptUrl ? { transcriptUrl } : {}) })
    idx++
  }

  if (!episodes.length) return null
  return {
    show: {
      title: showTitle,
      author: showAuthor,
      artwork: showArtwork,
      description: showDesc,
      feedUrl,
    },
    episodes,
  }
}
