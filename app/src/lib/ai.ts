/**
 * AI 客户端层：L1 内存 LRU + L2 IndexedDB（aiCache）双层持久化缓存 + SSE 低延迟流式解析。
 * 所有模型请求均经由同源服务端转发，客户端不接触服务端密钥。
 */
import { aiRequestHeaders, loadAiProfile } from './ai-settings'
import { MAX_TRANSCRIPTION_AUDIO_BYTES, TRANSCRIPTION_AUDIO_LIMIT_MESSAGE } from './podcast-audio'
import type { RemoteAsrCursor } from './podcast-audio'
import { mergeTranscriptSegments, segmentAudioBlob } from './audio-segmenter'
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
  const profile = loadAiProfile()
  const cacheKey = await contentCacheKey('explain-v3', { profile, ...req, sentence: cleanSentence })
  const cached = await getCached<SentenceExplanation>(cacheKey)
  if (cached) {
    onUpdate(cached, '')
    return cached
  }

  const res = await fetch('/api/ai/explain-sentence', {
    method: 'POST',
    headers: aiRequestHeaders(profile),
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
  const profile = loadAiProfile()
  const cacheKey = await contentCacheKey('vocab-v3', { profile, ...req, knownWords: [...new Set(req.knownWords.map(w => w.toLowerCase()))].sort() })
  const knownSet = new Set(req.knownWords.map(w => w.toLowerCase()))
  const cached = await getCached<ExtractedVocabItem[]>(cacheKey)
  if (cached) {
    return cached.filter(item => !knownSet.has(item.lemma) && !knownSet.has(item.term))
  }

  const res = await fetch('/api/ai/extract-vocab', {
    method: 'POST',
    headers: aiRequestHeaders(profile),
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
  const profile = loadAiProfile()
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
      const key = await contentCacheKey('podcast-zh-v3', { profile, title: req.title, sentences: group.map(({ i, en }) => ({ i, en })) })
      let data = await getCached<BatchResult>(key)
      for (let attempt = 0; !data && attempt < 2; attempt++) {
        let retryable = true
        try {
          const response = await fetch('/api/ai/translate-podcast', {
            method: 'POST', headers: aiRequestHeaders(profile),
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
  const results = await Promise.allSettled(Array.from({ length: Math.min(3, groups.length) }, () => worker().catch(error => { stopped = true; throw error })))
  await progress
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) throw failure.reason
  return snapshot()
}

export interface TranscribePodcastRequest {
  audioUrl?: string
  audioBlob?: Blob
  mimeType?: string
  title: string
  duration?: number
  transcriptUrl?: string
  officialOnly?: boolean
  resumeFromSec?: number
  /** Do not transcribe an entire remote episode just because the player is open. */
  targetCoveredSec?: number
  remoteCursor?: RemoteAsrCursor
  existingSentences?: Sentence[]
}

export interface TranscribePodcastResponse {
  sentences: Sentence[]
  keywords: Keyword[]
  partialClip?: boolean
  timestampsUnaligned?: boolean
  coveredSec?: number
  nextByteOffset?: number
  remoteCursor?: RemoteAsrCursor
  source?: 'official' | 'asr'
  transcriptPartial?: boolean
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('本地音频读取失败'))
    reader.readAsDataURL(blob)
  })
}

class TranscribeRequestError extends Error {
  readonly status: number
  readonly code?: string
  readonly retryAfterMs?: number

  constructor(message: string, status: number, code?: string, retryAfterMs?: number) {
    super(message)
    this.status = status
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value?.trim()) return undefined
  const seconds = Number(value)
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined
}

async function waitToRetry(delay: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, delay)
    signal?.addEventListener('abort', stop, { once: true })
  })
}

async function postTranscribeChunk(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<TranscribePodcastResponse> {
  const deadline = AbortSignal.timeout(55_000)
  const chunkSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    const res = await fetch('/api/ai/transcribe-podcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: chunkSignal,
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `请求失败 (${res.status})` })) as { error?: string; code?: string }
      throw new TranscribeRequestError(err.error || 'AI 字幕生成失败，请稍后重试', res.status, err.code,
        retryAfterMs(res.headers.get('Retry-After')))
    }
    return await res.json() as TranscribePodcastResponse
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) throw new Error('英文字幕识别超时，已保留现有字幕，可重试')
    throw error
  }
}

/**
 * 外部播客音频英文字幕获取与长音频分段转写：
 * - 始终传入 skipTranslation=true，英文字幕立刻落盘，中文翻译交由 TranslationScheduler 异步流式接管；
 * - 优先拉取 RSS 官方 <podcast:transcript>；
 * - 本地大音频通过 AudioContext 解码并分段为 16kHz 单声道 WAV 逐段识别、断点保存；
 * - 远程 MP3 支持按段继续识别并累加全局时间偏移，遇到非 MP3 容器或配额限制时诚实返回 partialClip。
 */
export async function transcribePodcastEpisode(
  req: TranscribePodcastRequest,
  signal?: AbortSignal,
  onProgress?: (partial: TranscribePodcastResponse) => Promise<void> | void,
): Promise<TranscribePodcastResponse> {
  signal?.throwIfAborted()

  if (req.officialOnly) return postTranscribeChunk({
    title: req.title,
    transcriptUrl: req.transcriptUrl,
    officialOnly: true,
    mediaDurationSec: req.duration,
    skipTranslation: true,
  }, signal)

  // 1) Local audio blob: segment safely if large so 60-120 min files never hit the 14 MiB Worker cap
  if (req.audioBlob) {
    const shouldSegment = req.audioBlob.size > MAX_TRANSCRIPTION_AUDIO_BYTES * 0.7 || (req.resumeFromSec ?? 0) > 0
    if (shouldSegment) {
      const segmented = await segmentAudioBlob(req.audioBlob, { resumeFromSec: req.resumeFromSec })
      if (segmented && segmented.chunks.length > 0) {
        let mergedSentences: Sentence[] = req.existingSentences ? [...req.existingSentences] : []
        let timestampsUnaligned = false
        let coveredSec = req.resumeFromSec ?? 0

        for (let idx = 0; idx < segmented.chunks.length; idx++) {
          signal?.throwIfAborted()
          const chunk = segmented.chunks[idx]
          const audioBase64 = await readBlobAsDataUrl(chunk.blob)
          const part = await postTranscribeChunk({
            audioBase64,
            mimeType: chunk.mimeType,
            title: req.title,
            duration: req.duration,
            timeOffset: chunk.startSec,
            skipTranslation: true,
          }, signal)

          mergedSentences = mergeTranscriptSegments(mergedSentences, part.sentences)
          timestampsUnaligned = timestampsUnaligned || Boolean(part.timestampsUnaligned)
          coveredSec = Math.max(coveredSec, part.coveredSec ?? chunk.endSec)
          const hasMore = idx < segmented.chunks.length - 1
          const progressResult: TranscribePodcastResponse = {
            sentences: mergedSentences,
            keywords: [],
            partialClip: hasMore,
            timestampsUnaligned,
            coveredSec,
            source: 'asr',
          }
          if (onProgress) await onProgress(progressResult)
        }

        return {
          sentences: mergedSentences,
          keywords: [],
          partialClip: false,
          timestampsUnaligned,
          coveredSec,
          source: 'asr',
        }
      }
    }

    if (req.audioBlob.size > MAX_TRANSCRIPTION_AUDIO_BYTES) {
      throw new Error(TRANSCRIPTION_AUDIO_LIMIT_MESSAGE)
    }
    const audioBase64 = await readBlobAsDataUrl(req.audioBlob)
    const result = await postTranscribeChunk({
      audioBase64,
      mimeType: req.mimeType || req.audioBlob.type || 'audio/mpeg',
      title: req.title,
      duration: req.duration,
      skipTranslation: true,
    }, signal)
    return {
      ...result,
      sentences: mergeTranscriptSegments(req.existingSentences ?? [], result.sentences),
    }
  }

  // Remote MP3 resume uses a persisted byte-and-time pair. The last spoken
  // cue is not the end of the audio segment (silence/ads may follow it).
  let cursor = req.remoteCursor
  const legacyCoverage = !cursor && req.existingSentences?.length
    ? Math.max(req.resumeFromSec ?? 0, req.existingSentences.at(-1)?.end ?? 0)
    : 0
  let mergedSentences: Sentence[] = cursor ? [...(req.existingSentences ?? [])] : []
  let coveredSec = cursor?.timeOffset ?? 0
  let timestampsUnaligned = cursor ? mergedSentences.some(s => s.start === s.end) : false
  let snapshot: TranscribePodcastResponse = {
    sentences: mergedSentences, keywords: [], partialClip: true, timestampsUnaligned, coveredSec,
    remoteCursor: cursor,
  }

  const horizon = Math.max(legacyCoverage, req.targetCoveredSec ?? coveredSec + 180)
  let chunkSeconds = cursor?.targetSeconds ?? (cursor ? 60 : 30)
  let hasHealthyChunk = Boolean(cursor)
  while (true) {
    signal?.throwIfAborted()
    let part: TranscribePodcastResponse
    let resized = false
    let rateRetries = 0
    for (;;) {
      try {
        part = await postTranscribeChunk({
          audioUrl: req.audioUrl,
          transcriptUrl: cursor ? undefined : req.transcriptUrl,
          mediaDurationSec: req.duration,
          title: req.title,
          duration: req.duration,
          timeOffset: cursor?.timeOffset ?? 0,
          byteOffset: cursor?.byteOffset ?? 0,
          sourceSize: cursor?.sourceSize,
          audioEtag: cursor?.etag,
          skipTranslation: true,
          chunkSeconds,
        }, signal)
        break
      } catch (error) {
        if (signal?.aborted || !(error instanceof TranscribeRequestError)) throw error
        if (!resized && chunkSeconds > 12 && error.code === 'asr_inference_timeout') {
          // Same audio version and cursor. Shrink only the failed frame window.
          resized = true
          chunkSeconds = Math.max(12, Math.floor(chunkSeconds / 2))
          continue
        }
        const delay = Math.max(1_000, error.retryAfterMs ?? (5_000 * 2 ** rateRetries))
        if (error.status === 429 && error.code !== 'asr_quota_exhausted' && rateRetries < 2 && delay <= 60_000) {
          rateRetries++
          await waitToRetry(delay, signal)
          continue
        }
        throw error
      }
    }
    signal?.throwIfAborted()
    mergedSentences = mergeTranscriptSegments(mergedSentences, part.sentences)
    timestampsUnaligned ||= Boolean(part.timestampsUnaligned)
    coveredSec = Math.max(coveredSec, part.coveredSec ?? 0)
    const next = part.remoteCursor
    const usableCursor = next && Number.isFinite(next.timeOffset) && next.timeOffset > (cursor?.timeOffset ?? 0) &&
      Number.isSafeInteger(next.byteOffset) && next.byteOffset > (cursor?.byteOffset ?? 0) ? next : undefined
    // Increase the normal window only after the uncapped opening request succeeds.
    if (!hasHealthyChunk && !resized) chunkSeconds = 60
    hasHealthyChunk = true
    if (usableCursor) usableCursor.targetSeconds = chunkSeconds
    snapshot = {
      sentences: mergedSentences,
      keywords: part.keywords ?? [],
      partialClip: Boolean(part.partialClip),
      timestampsUnaligned,
      coveredSec,
      nextByteOffset: usableCursor?.byteOffset,
      remoteCursor: usableCursor,
      source: part.source,
      transcriptPartial: part.transcriptPartial,
    }
    // Keep a legacy prefix available until a fresh, correctly aligned pass
    // covers it. Continue the fresh pass in memory, never append time-shifted duplicates.
    const ready = !legacyCoverage || coveredSec >= legacyCoverage || part.source === 'official'
    if (ready && onProgress) await onProgress(snapshot)
    if (!part.partialClip || !usableCursor || part.source === 'official') {
      if (!ready) throw new Error('这次未能补全现有字幕，已保留原字幕，可稍后重试')
      if (!mergedSentences.length) throw new Error('本次未识别到清晰英文，可稍后重试')
      return snapshot
    }
    cursor = usableCursor
    if (ready && coveredSec >= horizon && mergedSentences.length) return snapshot
  }
}
