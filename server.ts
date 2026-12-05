import express from 'express'
import type { Request, Response } from 'express'
import compression from 'compression'
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai'
import { XMLParser } from 'fast-xml-parser'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { searchPodcastDirectory } from './app/src/lib/podcast-directory.ts'
import { searchYoutubeVideos } from './app/functions/_lib/youtube-search.ts'
import { extractYoutubeVideoId, fetchYoutubeEpisode } from './app/functions/_lib/youtube.ts'
import { parsePodcastTranslationInput, translatePodcastSentences } from './app/functions/_lib/podcast-translation.ts'
import { audioMimeType, base64AudioPayload, base64AudioTooLarge, MAX_TRANSCRIPTION_AUDIO_BYTES, TRANSCRIPTION_AUDIO_LIMIT_MESSAGE } from './app/src/lib/podcast-audio.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = resolve(__dirname, 'public')
const DICT_DIR = join(PUBLIC_DIR, 'dict')
const APP_DIR = resolve(__dirname, 'app')
const DIST_DIR = join(APP_DIR, 'dist')
const PORT = Number(process.env.PORT || 3000)
const IS_PROD = process.env.NODE_ENV === 'production'

const TEXT_MODEL = 'gemini-4-hydrogen'
const TRANSCRIBE_MODEL = 'gemini-3.5-transcribe'

function createAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim()
  if (!apiKey) return null
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  })
}

const ai = createAiClient()

// ---------- In-Memory LRU Cache (Sub-ms repeat AI & dict lookups) ----------

class LruCache<V> {
  private readonly max: number
  private readonly map = new Map<string, { value: V; exp: number }>()

  constructor(max: number) {
    this.max = max
  }

  get(key: string): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (hit.exp < Date.now()) {
      this.map.delete(key)
      return undefined
    }
    this.map.delete(key)
    this.map.set(key, hit)
    return hit.value
  }

  set(key: string, value: V, ttlMs: number) {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, { value, exp: Date.now() + ttlMs })
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
  }
}

const aiCache = new LruCache<unknown>(800)
const feedCache = new LruCache<unknown>(120)
const searchCache = new LruCache<unknown>(120)

interface DictSense {
  pos: string
  zh: string
}

interface DictEntry {
  lemma?: string
  ph?: string
  senses: DictSense[]
}

const shardCache = new Map<string, Record<string, DictEntry>>()

function normalizeTerm(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/^[^a-z]+|[^a-z]+$/g, '')
    .replace(/\s+/g, ' ')
}

function shardKey(term: string): string {
  const letters = normalizeTerm(term).replace(/[^a-z]/g, '')
  if (letters.length >= 2) return letters.slice(0, 2)
  return `${letters[0] ?? '_'}_`
}

function tokenizeSentence(sentence: string): string[] {
  const tokens: string[] = []
  const re = /[A-Za-z]+(?:['\u2019-][A-Za-z]+)*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(sentence))) tokens.push(normalizeTerm(m[0]))
  return tokens
}

function phraseCandidates(tokens: string[], wordIndex: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (let len = 4; len >= 1; len--) {
    const startMin = Math.max(0, wordIndex - len + 1)
    const startMax = Math.min(wordIndex, tokens.length - len)
    for (let start = startMin; start <= startMax; start++) {
      const phrase = tokens.slice(start, start + len).join(' ')
      if (!phrase || seen.has(phrase)) continue
      seen.add(phrase)
      out.push(phrase)
    }
  }
  return out
}

async function loadDictEntries(terms: string[]): Promise<Map<string, DictEntry>> {
  const keys = new Set(terms.map(shardKey))
  const merged = new Map<string, DictEntry>()
  await Promise.all([...keys].map(async key => {
    let shard = shardCache.get(key)
    if (!shard) {
      try {
        const raw = await readFile(join(DICT_DIR, `${key}.json`), 'utf8')
        const parsed = JSON.parse(raw) as { entries?: Record<string, DictEntry> }
        shard = parsed.entries ?? {}
        shardCache.set(key, shard)
      } catch {
        shard = {}
        shardCache.set(key, shard)
      }
    }
    for (const [k, v] of Object.entries(shard)) merged.set(k, v)
  }))
  return merged
}

function compactMeaning(value: string): string {
  return value.trim().replace(/[，,；;、\s]+/g, '')
}

function toOtherMeanings(contextMeaning: string, ...entries: (DictEntry | undefined)[]) {
  const context = compactMeaning(contextMeaning)
  const seen = new Set<string>()
  const out: { partOfSpeech: string; zh: string }[] = []
  for (const entry of entries) {
    for (const sense of entry?.senses ?? []) {
      const zh = sense.zh.trim()
      const compact = compactMeaning(zh)
      if (!compact || (context && (context.includes(compact) || compact.includes(context)))) continue
      const partOfSpeech = sense.pos.replace(/\.$/, '')
      const key = `${partOfSpeech}|${compact}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ partOfSpeech, zh })
      if (out.length >= 6) return out
    }
  }
  return out
}

// ---------- SSRF-Safe URL Validation for Podcast Feeds & Audio Proxy ----------

function isPrivateIp(ip: string): boolean {
  const lower = ip.toLowerCase().trim()
  if (lower.includes(':')) {
    if (lower === '::1' || lower === '::') return true
    if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7))
    if (/^(fc|fd|fe[89ab]|ff)/i.test(lower)) return true
    return false
  }
  const parts = lower.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('链接格式无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http 或 https 链接')
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('不允许访问本地地址')
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('不允许访问内网地址')
    return parsed
  }
  const resolved = await dnsLookup(host, { all: true })
  if (!resolved.length || resolved.some(r => isPrivateIp(r.address))) {
    throw new Error('目标主机解析为受限地址')
  }
  return parsed
}

function parseDurationSeconds(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.round(raw))
  if (typeof raw !== 'string') return 0
  const trimmed = raw.trim()
  if (!trimmed) return 0
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const parts = trimmed.split(':').map(Number)
  if (parts.some(n => !Number.isFinite(n))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return 0
}

function stripHtml(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function formatDateIso(raw: unknown): string {
  if (typeof raw !== 'string') return new Date().toISOString().slice(0, 10)
  const ts = Date.parse(raw)
  if (!Number.isFinite(ts)) return new Date().toISOString().slice(0, 10)
  return new Date(ts).toISOString().slice(0, 10)
}

function parseJsonLoose<T>(raw: string | undefined): T | null {
  if (!raw) return null
  const trimmed = raw.trim()
  try {
    return JSON.parse(trimmed) as T
  } catch {
    const start = trimmed.indexOf('{')
    const arrStart = trimmed.indexOf('[')
    const useArray = arrStart >= 0 && (start < 0 || arrStart < start)
    const open = useArray ? '[' : '{'
    const close = useArray ? ']' : '}'
    const s = trimmed.indexOf(open)
    const e = trimmed.lastIndexOf(close)
    if (s >= 0 && e > s) {
      try {
        return JSON.parse(trimmed.slice(s, e + 1)) as T
      } catch {
        return null
      }
    }
    return null
  }
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
})

// ---------- Express App & Routes ----------

const app = express()
app.disable('x-powered-by')
app.use(compression({ threshold: 512 }))
app.use('/api/ai/transcribe-podcast', express.json({ limit: '20mb' }))
app.use(express.json({ limit: '2mb' }))

app.post('/api/ui-metrics', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.status(204).end()
})

/**
 * 1. 上下文点词查义：本地 ECDICT + Gemini gemini-4-hydrogen (ThinkingLevel.LOW)
 */
app.post('/api/lookup', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as {
      word?: unknown
      sentence?: unknown
      sentenceZh?: unknown
      wordIndex?: unknown
    }
    const sentence = typeof body.sentence === 'string' ? body.sentence.slice(0, 600) : ''
    const word = normalizeTerm(typeof body.word === 'string' ? body.word : '')
    const tokens = tokenizeSentence(sentence)
    let wordIndex = Number.isInteger(body.wordIndex) ? Number(body.wordIndex) : -1
    if (tokens[wordIndex] !== word) wordIndex = tokens.indexOf(word)

    if (!word) {
      res.status(400).json({ error: '缺少待查询词条' })
      return
    }

    const candidates = sentence && wordIndex >= 0 ? phraseCandidates(tokens, wordIndex) : [word]
    const entries = await loadDictEntries(candidates)
    const known = candidates.filter(c => entries.has(c))
    if (!known.includes(word) && entries.has(word)) known.push(word)

    const fallback = (reason?: string) => {
      const entry = entries.get(word)
      return {
        term: word,
        lemma: entry?.lemma ?? word,
        phonetic: entry?.ph ?? '',
        partOfSpeech: entry?.senses[0]?.pos.replace(/\.$/, '') ?? '',
        contextMeaning: '',
        explanation: '',
        otherMeanings: toOtherMeanings('', entry),
        source: 'dictionary' as const,
        ...(reason ? { reason } : {}),
      }
    }

    if (!sentence || !ai) {
      res.setHeader('Cache-Control', 'no-store')
      res.json(fallback(ai ? undefined : 'ai-unavailable'))
      return
    }

    const cacheKey = `lookup:${word}:${wordIndex}:${sentence}`
    const cached = aiCache.get(cacheKey)
    if (cached) {
      res.setHeader('Cache-Control', 'public, max-age=86400')
      res.json(cached)
      return
    }

    const candidateList = (known.length ? known : [word]).map(c => {
      const senses = entries.get(c)?.senses.slice(0, 4).map(s => `${s.pos}${s.zh}`).join(' / ')
      return `- ${c}${senses ? `：${senses}` : ''}`
    }).join('\n')

    const userPrompt = [
      `英文原句：${sentence}`,
      typeof body.sentenceZh === 'string' && body.sentenceZh ? `参考中文字幕：${body.sentenceZh}` : '',
      `被点击的词：${word}（句中第 ${wordIndex} 个词）`,
      '候选 term（必须从下列候选中选一个）：',
      candidateList,
    ].filter(Boolean).join('\n')

    const response = await ai.models.generateContent({
      model: TEXT_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: [
          '你是精准的英语词义消歧与词组识别专家。给定一句英文和其中被点击的词，判断它在本句里的真实中文含义。',
          '规则：',
          '1. 若该词与相邻词构成短语动词、习语或固定搭配，term 选完整词组；否则选该词本身。只能从候选列表里选。',
          '2. lemma 给出词典原形。',
          '3. partOfSpeech 用简洁英文词性：verb / noun / adjective / adverb / phrasal verb / idiom / preposition / conjunction。',
          '4. contextMeaning 为本句内简短准确的中文释义，勿翻译整句。',
          '5. explanation 用一句话中文点明语境含义与搭配逻辑。',
        ].join('\n'),
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            term: { type: Type.STRING },
            lemma: { type: Type.STRING },
            partOfSpeech: { type: Type.STRING },
            contextMeaning: { type: Type.STRING },
            explanation: { type: Type.STRING },
          },
          required: ['term', 'lemma', 'partOfSpeech', 'contextMeaning', 'explanation'],
        },
      },
    })

    const parsed = parseJsonLoose<Record<string, string>>(response.text)
    if (!parsed?.contextMeaning) {
      res.json(fallback('ai-parse-failed'))
      return
    }

    const allowed = new Set((known.length ? known : [word]).map(normalizeTerm))
    const term = allowed.has(normalizeTerm(parsed.term ?? '')) ? normalizeTerm(parsed.term) : word
    const entry = entries.get(term)
    const wordEntry = entries.get(word)

    const result = {
      term,
      lemma: normalizeTerm(parsed.lemma || entry?.lemma || term),
      phonetic: entry?.ph ?? wordEntry?.ph ?? '',
      partOfSpeech: parsed.partOfSpeech ?? '',
      contextMeaning: parsed.contextMeaning.trim(),
      explanation: (parsed.explanation ?? '').trim(),
      otherMeanings: toOtherMeanings(parsed.contextMeaning, entry, wordEntry),
      source: 'ai' as const,
    }

    aiCache.set(cacheKey, result, 1000 * 60 * 60 * 24)
    res.setHeader('Cache-Control', 'public, max-age=86400')
    res.json(result)
  } catch (error) {
    console.error('lookup api error', error)
    const word = normalizeTerm(typeof req.body?.word === 'string' ? req.body.word : '')
    const entries = word ? await loadDictEntries([word]) : new Map<string, DictEntry>()
    const entry = entries.get(word)
    res.json({
      term: word,
      lemma: entry?.lemma ?? word,
      phonetic: entry?.ph ?? '',
      partOfSpeech: entry?.senses[0]?.pos.replace(/\.$/, '') ?? '',
      contextMeaning: '',
      explanation: '',
      otherMeanings: toOtherMeanings('', entry),
      source: 'dictionary',
      reason: 'ai-unavailable',
    })
  }
})

/**
 * 2. 长难句 AI 语法拆解与意译（支持 SSE 低延迟流式推送）
 */
interface SentenceExplanation {
  translation: string
  backbone: string
  clauses: { part: string; role: string; explain: string }[]
  keyPhrases: { phrase: string; meaning: string }[]
  nuance: string
}

function parseDelimitedExplanation(raw: string): SentenceExplanation {
  const section = (tag: string) => {
    const m = raw.match(new RegExp(`\\[${tag}\\]([\\s\\S]*?)(?=\\[[A-Z_]+\\]|$)`))
    return m ? m[1].trim() : ''
  }
  const translation = section('TRANSLATION')
  const backbone = section('BACKBONE')
  const clausesRaw = section('CLAUSES')
  const phrasesRaw = section('PHRASES')
  const nuance = section('NUANCE')

  const clauses = clausesRaw
    .split('\n')
    .map(l => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean)
    .map(line => {
      const parts = line.split('|').map(s => s.trim())
      return {
        part: parts[0] ?? line,
        role: parts[1] ?? '成分解析',
        explain: parts[2] ?? '',
      }
    })

  const keyPhrases = phrasesRaw
    .split('\n')
    .map(l => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean)
    .map(line => {
      const [phrase, ...rest] = line.split(/[:：|]/)
      return {
        phrase: (phrase ?? '').trim(),
        meaning: rest.join('：').trim(),
      }
    })
    .filter(item => item.phrase)

  return { translation, backbone, clauses, keyPhrases, nuance }
}

app.post('/api/ai/explain-sentence', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    sentence?: unknown
    surroundingContext?: unknown
    bookTitle?: unknown
    stream?: unknown
  }
  const sentence = typeof body.sentence === 'string' ? body.sentence.trim().slice(0, 1200) : ''
  const surroundingContext = typeof body.surroundingContext === 'string' ? body.surroundingContext.trim().slice(0, 1200) : ''
  const bookTitle = typeof body.bookTitle === 'string' ? body.bookTitle.trim().slice(0, 120) : ''
  const wantStream = body.stream !== false

  if (!sentence) {
    res.status(400).json({ error: '请提供需要解析的英文句子' })
    return
  }

  if (!ai) {
    res.status(503).json({ error: 'AI 服务未配置 API Key，请检查 Settings > Secrets' })
    return
  }

  const cacheKey = `explain:${sentence}`
  const cached = aiCache.get(cacheKey) as { raw: string; parsed: SentenceExplanation } | undefined
  if (cached) {
    if (wantStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.write(`data: ${JSON.stringify({ type: 'delta', text: cached.raw })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done', parsed: cached.parsed, cached: true })}\n\n`)
      res.end()
      return
    }
    res.json({ parsed: cached.parsed, cached: true })
    return
  }

  const systemInstruction = [
    '你是顶级英语阅读与语言学精读教练，帮助中文母语者彻底读懂原版英文书与播客里的长难句。',
    '请严格按照以下 5 个标签顺序输出，简洁精准、无废话、不使用多余 Markdown 标题：',
    '[TRANSLATION]',
    '自然流畅的中文意译（贴合原文语境与文风）。',
    '[BACKBONE]',
    '一句话提炼英文核心主干（主谓宾），并附简短中文骨架翻译。',
    '[CLAUSES]',
    '每行一条，用 | 分隔：英文片段 | 语法成分（如定语从句/分词状语/倒装） | 在本句的作用与意思（最多 4 条）。',
    '[PHRASES]',
    '每行一条，用 ： 分隔：高价值词组或地道表达：精准中文释义（2–4 条）。',
    '[NUANCE]',
    '1–2 句话点出作者语气、隐喻或母语者惯用表达亮点。',
  ].join('\n')

  const userPrompt = [
    bookTitle ? `来源作品：${bookTitle}` : '',
    surroundingContext && surroundingContext !== sentence ? `上下文段落：${surroundingContext}` : '',
    `目标英文句子：${sentence}`,
  ].filter(Boolean).join('\n\n')

  if (wantStream) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()

    let closed = false
    req.on('close', () => { closed = true })

    try {
      const stream = await ai.models.generateContentStream({
        model: TEXT_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      })
      let fullText = ''
      for await (const chunk of stream) {
        if (closed) return
        const delta = chunk.text ?? ''
        if (!delta) continue
        fullText += delta
        res.write(`data: ${JSON.stringify({ type: 'delta', text: delta })}\n\n`)
      }
      const parsed = parseDelimitedExplanation(fullText)
      aiCache.set(cacheKey, { raw: fullText, parsed }, 1000 * 60 * 60 * 24)
      if (!closed) {
        res.write(`data: ${JSON.stringify({ type: 'done', parsed })}\n\n`)
        res.end()
      }
    } catch (error) {
      console.error('explain-sentence stream error', error)
      if (!closed) {
        const message = error instanceof Error ? error.message : 'AI 解析失败，请重试'
        res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`)
        res.end()
      }
    }
    return
  }

  try {
    const response = await ai.models.generateContent({
      model: TEXT_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    })
    const fullText = response.text ?? ''
    const parsed = parseDelimitedExplanation(fullText)
    aiCache.set(cacheKey, { raw: fullText, parsed }, 1000 * 60 * 60 * 24)
    res.json({ parsed })
  } catch (error) {
    console.error('explain-sentence error', error)
    res.status(502).json({ error: error instanceof Error ? error.message : 'AI 解析失败，请重试' })
  }
})

/**
 * 3. 章节高价值词汇提取（排除已标熟词汇，一键批量入 FSRS）
 */
app.post('/api/ai/extract-vocab', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as {
      text?: unknown
      chapterTitle?: unknown
      knownWords?: unknown
      limit?: unknown
    }
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, 12000) : ''
    const chapterTitle = typeof body.chapterTitle === 'string' ? body.chapterTitle.trim().slice(0, 120) : ''
    const knownSet = new Set(
      Array.isArray(body.knownWords)
        ? body.knownWords.filter((w): w is string => typeof w === 'string').map(normalizeTerm)
        : [],
    )
    const limit = Math.min(18, Math.max(5, Number(body.limit) || 12))

    if (!text || text.length < 40) {
      res.status(400).json({ error: '章节内容过短，无法提取词汇' })
      return
    }
    if (!ai) {
      res.status(503).json({ error: 'AI 服务未配置 API Key，请检查 Settings > Secrets' })
      return
    }

    const cacheKey = `vocab:${limit}:${text.slice(0, 400)}:${text.length}`
    const cached = aiCache.get(cacheKey) as { items: Record<string, string>[] } | undefined
    if (cached) {
      res.json({ items: cached.items.filter(item => !knownSet.has(normalizeTerm(item.lemma || item.term))) })
      return
    }

    const sampleKnown = [...knownSet].slice(0, 120).join(', ')
    const response = await ai.models.generateContent({
      model: TEXT_MODEL,
      contents: [
        chapterTitle ? `章节标题：${chapterTitle}` : '',
        sampleKnown ? `用户已掌握（尽量避开）：${sampleKnown}` : '',
        `请从以下英文正文提取 ${limit} 个最值得中国中高级学习者（六级/原版阅读水平）记忆的高价值单词或地道短语：\n\n${text}`,
      ].filter(Boolean).join('\n'),
      config: {
        systemInstruction: [
          '你是英语词汇教学专家。从英文章节中挑选最值得学习的高价值单词、短语动词或地道表达。',
          '规则：',
          '1. 避开过于基础的初中词（如 good, make, people）和专有人名地名。',
          '2. sentence 必须直接摘自正文包含该词的原句（不超过 220 字符）。',
          '3. meaning 给出该词在原句中的精准中文释义（简明）。',
          '4. reason 用 10–20 字说明为什么值得学（如"高频学术动词"、"地道隐喻搭配"）。',
        ].join('\n'),
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  term: { type: Type.STRING },
                  lemma: { type: Type.STRING },
                  kind: { type: Type.STRING },
                  partOfSpeech: { type: Type.STRING },
                  meaning: { type: Type.STRING },
                  sentence: { type: Type.STRING },
                  reason: { type: Type.STRING },
                },
                required: ['term', 'lemma', 'kind', 'partOfSpeech', 'meaning', 'sentence', 'reason'],
              },
            },
          },
          required: ['items'],
        },
      },
    })

    const parsed = parseJsonLoose<{ items?: Record<string, string>[] }>(response.text)
    const rawItems = Array.isArray(parsed?.items) ? parsed.items : []
    const dictMap = await loadDictEntries(rawItems.flatMap(item => [item.term, item.lemma]))

    const enriched = rawItems
      .map(item => {
        const term = normalizeTerm(item.term || '')
        const lemma = normalizeTerm(item.lemma || term)
        const dict = dictMap.get(lemma) ?? dictMap.get(term)
        return {
          term,
          lemma,
          kind: term.includes(' ') || item.kind === 'phrase' ? 'phrase' : 'word',
          phonetic: dict?.ph ?? '',
          partOfSpeech: item.partOfSpeech ?? dict?.senses[0]?.pos ?? '',
          meaning: (item.meaning ?? '').trim(),
          sentence: (item.sentence ?? '').trim(),
          reason: (item.reason ?? '').trim(),
        }
      })
      .filter(item => item.term && item.meaning)

    aiCache.set(cacheKey, { items: enriched }, 1000 * 60 * 60 * 12)
    res.json({
      items: enriched.filter(item => !knownSet.has(item.lemma) && !knownSet.has(item.term)),
    })
  } catch (error) {
    console.error('extract-vocab error', error)
    res.status(502).json({ error: error instanceof Error ? error.message : '章节提词失败，请重试' })
  }
})

/**
 * 4. 外部播客自动转写与双语时间轴字幕生成（本地 Gemini ASR + 内置 Ling 翻译）
 */
app.post('/api/ai/translate-podcast', async (req: Request, res: Response) => {
  let input: ReturnType<typeof parsePodcastTranslationInput>
  try { input = parsePodcastTranslationInput(req.body) } catch {
    res.status(400).json({ error: '请提供有效的英文字幕与时间轴' })
    return
  }
  try {
    res.json(await translatePodcastSentences({ LING_API_KEY: process.env.LING_API_KEY }, input.sentences, { title: input.title, includeKeywords: input.includeKeywords }))
  } catch {
    res.status(502).json({ error: '字幕翻译暂时未完成，请稍后重试' })
  }
})

app.post('/api/ai/transcribe-podcast', async (req: Request, res: Response) => {
  try {
    if (!ai) {
      res.status(503).json({ error: 'AI 服务未配置 API Key，请检查 Settings > Secrets' })
      return
    }
    const body = (req.body ?? {}) as {
      audioUrl?: unknown
      audioBase64?: unknown
      mimeType?: unknown
      title?: unknown
      duration?: unknown
    }
    const title = typeof body.title === 'string' ? body.title.slice(0, 200) : 'Podcast Episode'
    const knownDuration = Number(body.duration) > 0 ? Number(body.duration) : 0

    let base64Audio = ''
    let mimeType = audioMimeType(body.mimeType)
    let partialClip = false

    if (typeof body.audioBase64 === 'string' && body.audioBase64.length > 0) {
      base64Audio = base64AudioPayload(body.audioBase64)
      if (base64AudioTooLarge(base64Audio) || Buffer.byteLength(base64Audio, 'base64') > MAX_TRANSCRIPTION_AUDIO_BYTES) {
        res.status(413).json({ error: TRANSCRIPTION_AUDIO_LIMIT_MESSAGE })
        return
      }
    } else if (typeof body.audioUrl === 'string' && body.audioUrl.trim()) {
      const safeUrl = await assertSafePublicUrl(body.audioUrl.trim())
      // Cap download at 10MB (~10 minutes of 128kbps MP3) for fast, reliable transcription
      const MAX_BYTES = 10 * 1024 * 1024
      const upstream = await fetch(safeUrl.toString(), {
        headers: {
          'User-Agent': 'DailyListeningPodcastClient/1.0',
          Range: `bytes=0-${MAX_BYTES - 1}`,
        },
        redirect: 'follow',
      })
      if (!upstream.ok && upstream.status !== 206) {
        res.status(502).json({ error: `音频源拉取失败（HTTP ${upstream.status}）` })
        return
      }
      const ct = upstream.headers.get('content-type')
      if (ct && ct.includes('audio/')) mimeType = ct.split(';')[0].trim()
      const totalSize = Number(upstream.headers.get('content-range')?.split('/')[1] || upstream.headers.get('content-length') || 0)
      const buf = Buffer.from(await upstream.arrayBuffer())
      const sliced = buf.length > MAX_BYTES ? buf.subarray(0, MAX_BYTES) : buf
      if (totalSize > sliced.length) partialClip = true
      base64Audio = sliced.toString('base64')
    } else {
      res.status(400).json({ error: '请提供音频地址或本地音频数据' })
      return
    }

    // Step 1: High-accuracy English audio transcription with gemini-3.5-transcribe
    const transcribeRes = await ai.models.generateContent({
      model: TRANSCRIBE_MODEL,
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: base64Audio,
            },
          },
          {
            text: `Transcribe this English podcast episode ("${title}") accurately sentence by sentence with approximate timestamps in [MM:SS] format at the start of each sentence or utterance. Keep natural punctuation.`,
          },
        ],
      },
    })

    const rawTranscript = (transcribeRes.text ?? '').trim()
    if (!rawTranscript || rawTranscript.length < 15) {
      res.status(502).json({ error: '未能从音频中识别出有效英文语音，请确认音频可正常播放' })
      return
    }

    // Step 2: Structure into bilingual Sentence[] with timestamps + key vocabulary using gemini-4-hydrogen
    const effectiveDuration = knownDuration > 0
      ? (partialClip ? Math.min(knownDuration, 600) : knownDuration)
      : Math.max(60, Math.round(rawTranscript.split(/\s+/).length / 2.4))

    if (process.env.LING_API_KEY) {
      // Parse the recognizer's timestamp markers locally; the translator only receives text.
      const matches = [...rawTranscript.matchAll(/\[(\d{1,3}):(\d{2})(?:\.(\d+))?\]\s*([\s\S]*?)(?=\[\d{1,3}:\d{2}(?:\.\d+)?\]|$)/g)]
      const lines = matches.length
        ? matches.map((match, i) => ({
          i,
          start: Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || 0}`),
          end: effectiveDuration,
          en: match[4].trim(),
        })).filter(line => line.en)
        : rawTranscript.split(/(?<=[.!?])\s+/).filter(Boolean).map((en, i, all) => ({
          i, start: effectiveDuration * i / all.length, end: effectiveDuration * (i + 1) / all.length, en,
        }))
      for (let i = 0; i < lines.length; i++) {
        lines[i].end = Math.max(lines[i].start + 0.1, lines[i + 1]?.start ?? effectiveDuration)
      }
      const translated = await translatePodcastSentences({ LING_API_KEY: process.env.LING_API_KEY }, lines, { title })
      res.json({ ...translated, partialClip })
      return
    }

    const alignRes = await ai.models.generateContent({
      model: TEXT_MODEL,
      contents: [
        `节目标题：${title}`,
        `音频估算时长：${effectiveDuration} 秒`,
        `原始转写稿：\n${rawTranscript.slice(0, 22000)}`,
      ].join('\n\n'),
      config: {
        systemInstruction: [
          '你是英语播客双语字幕工程师。把原始英文转写稿整理成逐句对齐的双语 JSON 字幕，并提取 5–8 个重点词汇。',
          '规则：',
          '1. 每条句子包含 start（开始秒数，浮点数）、end（结束秒数，递增且不重叠）、en（自然干净的英文原句，去掉 [MM:SS] 标记）、zh（地道流畅的中文翻译）。',
          '2. 若原转写含 [MM:SS] 时间戳则严格换算成秒；若缺失则按字数比例均匀分布在 0 到音频时长之间。',
          '3. keywords 提取 5–8 个本集高价值英文词或词组及简明中文解释。',
        ].join('\n'),
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            sentences: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  start: { type: Type.NUMBER },
                  end: { type: Type.NUMBER },
                  en: { type: Type.STRING },
                  zh: { type: Type.STRING },
                },
                required: ['start', 'end', 'en', 'zh'],
              },
            },
            keywords: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  term: { type: Type.STRING },
                  def: { type: Type.STRING },
                },
                required: ['term', 'def'],
              },
            },
          },
          required: ['sentences', 'keywords'],
        },
      },
    })

    const structured = parseJsonLoose<{
      sentences?: { start: number; end: number; en: string; zh: string }[]
      keywords?: { term: string; def: string }[]
    }>(alignRes.text)

    let sentences = (structured?.sentences ?? [])
      .filter(s => typeof s.en === 'string' && s.en.trim())
      .map((s, idx) => ({
        i: idx,
        start: Math.max(0, Number(s.start) || 0),
        end: Math.max(0, Number(s.end) || 0),
        en: s.en.trim(),
        zh: (s.zh ?? '').trim(),
      }))

    // Ensure strictly non-decreasing valid timestamps
    for (let i = 0; i < sentences.length; i++) {
      const prevEnd = i > 0 ? sentences[i - 1].end : 0
      if (sentences[i].start < prevEnd) sentences[i].start = prevEnd
      if (sentences[i].end <= sentences[i].start) {
        sentences[i].end = Number((sentences[i].start + Math.max(2, sentences[i].en.split(/\s+/).length * 0.42)).toFixed(2))
      }
    }

    if (!sentences.length) {
      // Fallback: split rawTranscript directly into sentences
      const lines = rawTranscript.split(/(?<=[.!?])\s+/).filter(Boolean)
      const step = effectiveDuration / Math.max(1, lines.length)
      sentences = lines.map((line, idx) => ({
        i: idx,
        start: Number((idx * step).toFixed(2)),
        end: Number(((idx + 1) * step).toFixed(2)),
        en: line.replace(/^\[\d{1,2}:\d{2}\]\s*/, '').trim(),
        zh: '',
      }))
    }

    res.json({
      sentences,
      keywords: (structured?.keywords ?? []).slice(0, 10),
      partialClip,
    })
  } catch {
    console.warn('Podcast transcription or translation could not complete')
    res.status(502).json({ error: '音频识别或字幕翻译暂未完成，请稍后重试' })
  }
})

/**
 * 5. 应用内全球播客搜索（Apple Podcasts / iTunes Directory）
 */
app.get('/api/podcasts/search', async (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    if (!q) {
      res.json({ results: [] })
      return
    }
    const cacheKey = `search:${q.toLowerCase()}`
    const cached = searchCache.get(cacheKey)
    if (cached) {
      res.setHeader('Cache-Control', 'public, max-age=300')
      res.json(cached)
      return
    }

    const results = await searchPodcastDirectory(q)
    const payload = { results }
    searchCache.set(cacheKey, payload, 1000 * 60 * 10)
    res.setHeader('Cache-Control', 'public, max-age=300')
    res.json(payload)
  } catch (error) {
    console.error('podcast search error', error)
    res.status(502).json({ error: '播客搜索失败，请检查网络或直接粘贴 RSS 链接' })
  }
})

/**
 * 6. 万能播客链接/RSS 解析：支持 Apple Podcasts 网页链接、RSS/Atom XML、音频直链
 */
app.get('/api/podcasts/feed', async (req: Request, res: Response) => {
  try {
    let targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : ''
    if (!targetUrl) {
      res.status(400).json({ error: '请提供播客 RSS 或音频链接' })
      return
    }
    if (!/^https?:\/\//i.test(targetUrl)) targetUrl = `https://${targetUrl}`

    const cacheKey = `feed:${targetUrl}`
    const cached = feedCache.get(cacheKey)
    if (cached) {
      res.setHeader('Cache-Control', 'public, max-age=300')
      res.json(cached)
      return
    }

    // Resolve Apple Podcasts share link -> RSS feedUrl via iTunes Lookup API
    const appleMatch = targetUrl.match(/podcasts\.apple\.com\/.*\/id(\d+)/i)
    if (appleMatch) {
      const lookupRes = await fetch(`https://itunes.apple.com/lookup?id=${appleMatch[1]}&entity=podcast`, {
        headers: { 'User-Agent': 'DailyListeningPodcastClient/1.0' },
      })
      if (lookupRes.ok) {
        const lookupData = await lookupRes.json() as { results?: { feedUrl?: string }[] }
        const resolvedFeed = lookupData.results?.[0]?.feedUrl
        if (resolvedFeed) targetUrl = resolvedFeed
      }
    }

    const safeUrl = await assertSafePublicUrl(targetUrl)

    // Direct audio URL shortcut
    if (/\.(mp3|m4a|wav|ogg|aac|opus)(\?.*)?$/i.test(safeUrl.pathname)) {
      const fileName = decodeURIComponent(safeUrl.pathname.split('/').pop() || 'Imported Audio').replace(/\.[^.]+$/, '')
      const payload = {
        show: {
          title: '直链导入播客',
          author: safeUrl.hostname,
          artwork: '',
          description: '',
          feedUrl: safeUrl.toString(),
        },
        episodes: [{
          id: `direct-${Date.now()}`,
          title: fileName,
          date: new Date().toISOString().slice(0, 10),
          duration: 0,
          audioUrl: safeUrl.toString(),
          cover: '',
          description: safeUrl.toString(),
        }],
      }
      res.json(payload)
      return
    }

    const upstream = await fetch(safeUrl.toString(), {
      headers: {
        'User-Agent': 'DailyListeningPodcastClient/1.0 (+https://podcasts.apple.com)',
        Accept: 'application/rss+xml, application/xml, text/xml, audio/*;q=0.8, */*;q=0.5',
      },
      redirect: 'follow',
    })

    if (!upstream.ok) {
      res.status(502).json({ error: `无法读取该播客源（HTTP ${upstream.status}）` })
      return
    }

    const contentType = upstream.headers.get('content-type') || ''
    if (contentType.startsWith('audio/')) {
      const title = decodeURIComponent(safeUrl.pathname.split('/').pop() || 'Imported Audio').replace(/\.[^.]+$/, '')
      const payload = {
        show: {
          title: '直链导入播客',
          author: safeUrl.hostname,
          artwork: '',
          description: '',
          feedUrl: safeUrl.toString(),
        },
        episodes: [{
          id: `direct-${Date.now()}`,
          title,
          date: new Date().toISOString().slice(0, 10),
          duration: 0,
          audioUrl: safeUrl.toString(),
          cover: '',
          description: '',
        }],
      }
      res.json(payload)
      return
    }

    const xmlText = await upstream.text()
    const doc = xmlParser.parse(xmlText) as Record<string, unknown>
    const rss = doc.rss as { channel?: Record<string, unknown> } | undefined
    const channel = rss?.channel ?? (doc.feed as Record<string, unknown> | undefined)

    if (!channel) {
      res.status(422).json({ error: '该链接不是有效的播客 RSS 或音频地址，请尝试直接搜索节目名' })
      return
    }

    const itunesImage = channel['itunes:image'] as { '@_href'?: string } | undefined
    const stdImage = channel.image as { url?: string } | undefined
    const showArtwork = itunesImage?.['@_href'] || stdImage?.url || ''
    const showTitle = stripHtml(channel.title) || safeUrl.hostname
    const showAuthor = stripHtml(channel['itunes:author'] || channel.author || '')
    const showDesc = stripHtml(channel.description || channel['itunes:summary'] || '').slice(0, 300)

    const rawItems = channel.item ?? channel.entry ?? []
    const itemList = Array.isArray(rawItems) ? rawItems : [rawItems]

    const episodes = itemList
      .slice(0, 50)
      .map((item: Record<string, unknown>, idx: number) => {
        const enc = item.enclosure as { '@_url'?: string; '@_type'?: string } | { '@_url'?: string }[] | undefined
        const encUrl = Array.isArray(enc) ? enc[0]?.['@_url'] : enc?.['@_url']
        const mediaContent = item['media:content'] as { '@_url'?: string } | { '@_url'?: string }[] | undefined
        const mediaUrl = Array.isArray(mediaContent) ? mediaContent[0]?.['@_url'] : mediaContent?.['@_url']
        const audioUrl = (encUrl || mediaUrl || '').trim()
        if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) return null
        const epImg = (item['itunes:image'] as { '@_href'?: string } | undefined)?.['@_href'] || showArtwork
        const rawGuid = item.guid as { '#text'?: string } | string | undefined
        const guid = typeof rawGuid === 'string' ? rawGuid : (rawGuid?.['#text'] || `${audioUrl}-${idx}`)
        return {
          id: guid,
          title: stripHtml(item.title) || `Episode ${idx + 1}`,
          date: formatDateIso(item.pubDate || item.published || item.updated),
          duration: parseDurationSeconds(item['itunes:duration']),
          audioUrl,
          cover: epImg,
          description: stripHtml(item['itunes:summary'] || item.description || item.summary || '').slice(0, 260),
        }
      })
      .filter((ep): ep is NonNullable<typeof ep> => ep !== null)

    if (!episodes.length) {
      res.status(422).json({ error: 'RSS 源里没有找到可播放的音频单集' })
      return
    }

    const payload = {
      show: {
        title: showTitle,
        author: showAuthor,
        artwork: showArtwork,
        description: showDesc,
        feedUrl: safeUrl.toString(),
      },
      episodes,
    }
    feedCache.set(cacheKey, payload, 1000 * 60 * 10)
    res.setHeader('Cache-Control', 'public, max-age=300')
    res.json(payload)
  } catch (error) {
    console.error('podcast feed parse error', error)
    res.status(502).json({ error: error instanceof Error ? error.message : '播客源解析失败，请稍后重试' })
  }
})

/**
 * 7. CORS-Safe + Range 206 音频流代理：彻底解决外部播客音频跨域与快进问题
 */
async function handleAudioProxy(req: Request, res: Response, isHead: boolean) {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : ''
    if (!rawUrl) {
      res.status(400).send('Missing url')
      return
    }
    const safeUrl = await assertSafePublicUrl(rawUrl)
    const headers: Record<string, string> = {
      'User-Agent': 'DailyListeningPodcastClient/1.0',
    }
    if (req.headers.range) headers.Range = req.headers.range
    if (req.headers['if-range']) headers['If-Range'] = String(req.headers['if-range'])

    const controller = new AbortController()
    req.on('close', () => controller.abort())

    const upstream = await fetch(safeUrl.toString(), {
      method: isHead ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow',
      signal: controller.signal,
    })

    res.status(upstream.status)
    const passHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']
    for (const h of passHeaders) {
      const val = upstream.headers.get(h)
      if (val) res.setHeader(h, val)
    }
    if (!upstream.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Cache-Control', 'public, max-age=86400')

    if (isHead || !upstream.body) {
      res.end()
      return
    }
    const nodeStream = Readable.fromWeb(upstream.body as unknown as Parameters<typeof Readable.fromWeb>[0])
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502).end()
      else res.end()
    })
    nodeStream.pipe(res)
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') return
    console.error('audio proxy error', error)
    if (!res.headersSent) {
      res.status(502).send(error instanceof Error ? error.message : 'Audio proxy failed')
    }
  }
}

app.head('/api/podcasts/audio-proxy', (req, res) => { void handleAudioProxy(req, res, true) })
app.get('/api/podcasts/audio-proxy', (req, res) => { void handleAudioProxy(req, res, false) })

/**
 * 8. YouTube 视频链接解析：提取元数据、原生英中双语字幕与可选音频流
 */
app.get('/api/youtube/search', async (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0,160) : ''
  if (!q) {res.json({results:[]});return}
  try {res.json({results:await searchYoutubeVideos(q)})}
  catch {res.status(502).json({error:'YouTube 搜索暂不可用，请稍后重试'})}
})

app.get('/api/youtube/import', async (req: Request, res: Response) => {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : ''
    const videoId = extractYoutubeVideoId(rawUrl)
    if (!videoId) {
      res.status(400).json({ error: '请输入有效的 YouTube 视频链接（支持 youtube.com/watch、youtu.be、shorts）' })
      return
    }
    const cacheKey = `yt:${videoId}`
    const cached = feedCache.get(cacheKey)
    if (cached) {
      res.json(cached)
      return
    }
    const payload = await fetchYoutubeEpisode(videoId)
    feedCache.set(cacheKey, payload, 1000 * 60 * 30)
    res.json(payload)
  } catch (error) {
    console.error('youtube import error', error)
    res.status(502).json({ error: error instanceof Error ? error.message : '解析 YouTube 视频失败' })
  }
})

// ---------- Vite Middleware (Dev) or Static Assets (Prod) ----------

async function startServer() {
  if (!IS_PROD) {
    const requireFromApp = createRequire(join(APP_DIR, 'package.json'))
    const viteEntry = pathToFileURL(requireFromApp.resolve('vite')).href
    const { createServer } = await import(viteEntry) as typeof import('vite')
    const vite = await createServer({
      root: APP_DIR,
      configFile: join(APP_DIR, 'vite.config.ts'),
      server: {
        middlewareMode: true,
        allowedHosts: true,
      },
      appType: 'spa',
    })
    app.use(vite.middlewares)
  } else {
    app.use('/dict', express.static(join(PUBLIC_DIR, 'dict'), { maxAge: '365d', immutable: true }))
    app.use('/covers', express.static(join(PUBLIC_DIR, 'covers'), { maxAge: '30d' }))
    app.use('/examples', express.static(join(PUBLIC_DIR, 'examples'), { maxAge: '7d' }))
    app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }))
    if (existsSync(DIST_DIR)) {
      app.use(express.static(DIST_DIR, { maxAge: '7d' }))
      app.get('*', (_req, res) => {
        res.sendFile(join(DIST_DIR, 'index.html'))
      })
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Daily Listening server ready at http://0.0.0.0:${PORT} (${IS_PROD ? 'production' : 'dev'})`)
  })
}

void startServer()
