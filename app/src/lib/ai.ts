/**
 * AI 客户端层：L1 内存 LRU + L2 IndexedDB（aiCache）双层持久化缓存 + SSE 低延迟流式解析。
 * 所有模型请求均经由同源服务端转发，客户端不接触服务端密钥。
 */
import { MAX_TRANSCRIPTION_AUDIO_BYTES, TRANSCRIPTION_AUDIO_LIMIT_MESSAGE } from './podcast-audio'
import { db } from './db'
import type { SentenceClauseNote } from './db'
import type { Keyword, Sentence } from './types'

export interface SentenceExplanation {
  translation: string
  backbone: string
  clauses: SentenceClauseNote[]
  keyPhrases: { phrase: string; meaning: string }[]
  nuance: string
}

export interface ExtractedVocabItem {
  term: string
  lemma: string
  kind: 'word' | 'phrase'
  phonetic: string
  partOfSpeech: string
  meaning: string
  sentence: string
  reason: string
}

const L1_LIMIT = 200
const L2_TTL_MS = 1000 * 60 * 60 * 24 * 30
const l1Cache = new Map<string, { value: unknown; expiresAt: number }>()

function setL1(key: string, value: unknown, expiresAt: number) {
  if (l1Cache.has(key)) l1Cache.delete(key)
  l1Cache.set(key, { value, expiresAt })
  if (l1Cache.size > L1_LIMIT) {
    const oldest = l1Cache.keys().next().value
    if (oldest !== undefined) l1Cache.delete(oldest)
  }
}

async function getCached<T>(key: string): Promise<T | null> {
  const memory = l1Cache.get(key)
  if (memory && memory.expiresAt > Date.now()) {
    l1Cache.delete(key); l1Cache.set(key, memory)
    return memory.value as T
  }
  l1Cache.delete(key)
  try {
    const hit = await db.aiCache.get(key)
    if (hit && hit.expiresAt > Date.now()) {
      setL1(key, hit.value, hit.expiresAt)
      return hit.value as T
    }
  } catch {
    // IndexedDB unavailable in restricted mode
  }
  return null
}

async function putCached(key: string, value: unknown) {
  const expiresAt = Date.now() + L2_TTL_MS
  setL1(key, value, expiresAt)
  try {
    await db.aiCache.put({ key, value, expiresAt })
  } catch {
    // Cache failure never blocks UX
  }
}

async function contentCacheKey(namespace: string, input: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)))
  return namespace + ':' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function parseStreamedExplanation(raw: string): SentenceExplanation {
  const section = (tag: string) => {
    const m = raw.match(new RegExp(`\\[${tag}\\]([\\s\\S]*?)(?=\\[[A-Z_]+\\]|$)`))
    return m ? m[1].trim() : ''
  }
  const translation = section('TRANSLATION')
  const backbone = section('BACKBONE')
  const clauses = section('CLAUSES')
    .split('\n')
    .map(l => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean)
    .map(line => {
      const parts = line.split('|').map(s => s.trim())
      return { part: parts[0] ?? line, role: parts[1] ?? '成分解析', explain: parts[2] ?? '' }
    })
  const keyPhrases = section('PHRASES')
    .split('\n')
    .map(l => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean)
    .map(line => {
      const [phrase, ...rest] = line.split(/[:：|]/)
      return { phrase: (phrase ?? '').trim(), meaning: rest.join('：').trim() }
    })
    .filter(item => item.phrase)
  const nuance = section('NUANCE')
  return { translation, backbone, clauses, keyPhrases, nuance }
}

/**
 * 长难句流式语法拆解：
 * 1) L1/L2 命中时 <2ms 瞬间返回；
 * 2) 未命中时通过 SSE 逐字流式渲染，首字约 250ms 呈现。
 */
export async function explainSentenceStream(
  req: { sentence: string; surroundingContext?: string; bookTitle?: string },
  onUpdate: (partial: SentenceExplanation, rawText: string) => void,
  signal?: AbortSignal,
): Promise<SentenceExplanation> {
  const cleanSentence = req.sentence.trim()
  const cacheKey = await contentCacheKey('explain-v2', { ...req, sentence: cleanSentence })
  const cached = await getCached<SentenceExplanation>(cacheKey)
  if (cached) {
    onUpdate(cached, '')
    return cached
  }

  const res = await fetch('/api/ai/explain-sentence', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...req, sentence: cleanSentence, stream: true }),
    signal,
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `请求失败 (${res.status})` })) as { error?: string }
    throw new Error(err.error || `AI 解析失败 (${res.status})`)
  }

  const reader = res.body?.getReader()
  if (!reader) {
    const data = await res.json() as { parsed: SentenceExplanation }
    await putCached(cacheKey, data.parsed)
    onUpdate(data.parsed, '')
    return data.parsed
  }

  const decoder = new TextDecoder()
  let sseBuffer = ''
  let rawAccum = ''
  let finalParsed: SentenceExplanation | null = null

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    sseBuffer += decoder.decode(value, { stream: true })
    const events = sseBuffer.split('\n\n')
    sseBuffer = events.pop() ?? ''

    for (const chunk of events) {
      const line = chunk.trim()
      if (!line.startsWith('data:')) continue
      const payloadStr = line.slice(5).trim()
      if (!payloadStr) continue
      let payload: { type?: string; text?: string; parsed?: SentenceExplanation; error?: string }
      try {
        payload = JSON.parse(payloadStr) as typeof payload
      } catch {
        continue
      }
      if (payload.type === 'error') {
        throw new Error(payload.error || 'AI 解析中断')
      }
      if (payload.type === 'delta' && payload.text) {
        rawAccum += payload.text
        onUpdate(parseStreamedExplanation(rawAccum), rawAccum)
      }
      if (payload.type === 'done' && payload.parsed) {
        finalParsed = payload.parsed
      }
    }
  }

  const result = finalParsed ?? parseStreamedExplanation(rawAccum)
  if (result.translation || result.backbone) {
    await putCached(cacheKey, result)
  }
  onUpdate(result, rawAccum)
  return result
}

/** 章节高价值词汇提取（带 L1/L2 缓存） */
export async function extractChapterVocab(
  req: { text: string; chapterTitle?: string; knownWords: string[]; limit?: number },
  signal?: AbortSignal,
): Promise<ExtractedVocabItem[]> {
  const cacheKey = await contentCacheKey('vocab-v2', { ...req, knownWords: [...new Set(req.knownWords.map(w => w.toLowerCase()))].sort() })
  const knownSet = new Set(req.knownWords.map(w => w.toLowerCase()))
  const cached = await getCached<ExtractedVocabItem[]>(cacheKey)
  if (cached) {
    return cached.filter(item => !knownSet.has(item.lemma) && !knownSet.has(item.term))
  }

  const res = await fetch('/api/ai/extract-vocab', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
    signal,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `请求失败 (${res.status})` })) as { error?: string }
    throw new Error(err.error || '章节提词失败，请重试')
  }
  const data = await res.json() as { items?: ExtractedVocabItem[] }
  const items = data.items ?? []
  if (items.length) await putCached(cacheKey, items)
  return items
}

/** Reuse imported English captions and translate only rows missing Chinese. */
export async function translatePodcastTranscript(
  req: { sentences: Sentence[]; keywords: Keyword[]; title: string; partialClip?: boolean },
  signal?: AbortSignal,
  onProgress?: (result: { sentences: Sentence[]; keywords: Keyword[]; partialClip?: boolean }) => Promise<void> | void,
): Promise<{ sentences: Sentence[]; keywords: Keyword[]; partialClip?: boolean }> {
  const pending = req.sentences.filter(sentence => !sentence.zh?.trim())
  if (!pending.length) return req
  type BatchResult = { sentences?: Sentence[]; keywords?: Keyword[] }
  // Two model batches per HTTP request stay well below edge subrequest limits.
  const groups: Sentence[][] = []
  for (let i = 0; i < pending.length; i += 48) groups.push(pending.slice(i, i + 48))
  const translations = new Map<number, string>()
  let keywords: Keyword[] = []
  let next = 0
  let stopped = false
  const snapshot = () => ({
    sentences: req.sentences.map(sentence => sentence.zh?.trim() ? sentence : { ...sentence, zh: translations.get(sentence.i) || '' }),
    keywords: req.keywords.length ? req.keywords : keywords,
    partialClip: req.partialClip,
  })
  // Serialize progress writes so an older snapshot cannot overwrite newer Chinese.
  let progress = Promise.resolve()
  const worker = async () => {
    while (!stopped && next < groups.length) {
      const index = next++
      const group = groups[index]
      signal?.throwIfAborted()
      const key = await contentCacheKey('podcast-zh-v2', {title:req.title, sentences:group.map(({i,en})=>({i,en}))})
      let data = await getCached<BatchResult>(key)
      for (let attempt = 0; !data && attempt < 2; attempt++) {
        let retryable = true
        try {
          const response = await fetch('/api/ai/translate-podcast', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: req.title, includeKeywords: index === 0 && !req.keywords.length, sentences: group.map(({ i, start, end, en }) => ({ i, start, end, en })) }),
            signal,
          })
          if (!response.ok) {
            retryable = response.status >= 500 || response.status === 408
            const error = await response.json().catch(() => ({})) as { error?: string }
            throw new Error(error.error || '字幕翻译暂时未完成，请重试；已完成的中文会保留')
          }
          data = await response.json() as BatchResult
        } catch (error) {
          if (signal?.aborted || !retryable || attempt === 1) throw error
        }
      }
      if (!data) throw new Error('字幕翻译暂时未完成，请重试')
      const rows = new Map((data.sentences ?? []).map(sentence => [sentence.i, sentence.zh]))
      if (group.some(sentence => !rows.get(sentence.i)?.trim())) throw new Error('字幕翻译不完整，请重试')
      await putCached(key, data)
      for (const sentence of group) translations.set(sentence.i, rows.get(sentence.i)!)
      if (index === 0) keywords = data.keywords ?? []
      if (onProgress) {
        const current = snapshot()
        progress = progress.then(() => onProgress(current)).then(() => {})
        await progress
      }
    }
  }
  const results = await Promise.allSettled(Array.from({length:Math.min(3,groups.length)},()=>worker().catch(error=>{stopped=true;throw error})))
  await progress
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) throw failure.reason
  return snapshot()
}

/** 外部播客音频 AI 自动转写与双语对齐 */
export async function transcribePodcastEpisode(
  req: { audioUrl?: string; audioBlob?: Blob; mimeType?: string; title: string; duration?: number },
  signal?: AbortSignal,
): Promise<{ sentences: Sentence[]; keywords: Keyword[]; partialClip?: boolean }> {
  let audioBase64: string | undefined
  let mimeType = req.mimeType
  if (req.audioBlob) {
    if (req.audioBlob.size > MAX_TRANSCRIPTION_AUDIO_BYTES) throw new Error(TRANSCRIPTION_AUDIO_LIMIT_MESSAGE)
    mimeType = mimeType || req.audioBlob.type || 'audio/mpeg'
    audioBase64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(new Error('本地音频读取失败'))
      reader.readAsDataURL(req.audioBlob!)
    })
  }

  const res = await fetch('/api/ai/transcribe-podcast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      audioUrl: req.audioUrl,
      audioBase64,
      mimeType,
      title: req.title,
      duration: req.duration,
    }),
    signal,
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `请求失败 (${res.status})` })) as { error?: string }
    throw new Error(err.error || 'AI 字幕生成失败，请稍后重试')
  }
  return res.json() as Promise<{ sentences: Sentence[]; keywords: Keyword[]; partialClip?: boolean }>
}
