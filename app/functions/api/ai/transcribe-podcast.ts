/**
 * Cloudflare Pages Function: POST /api/ai/transcribe-podcast
 * 播客英文字幕获取与语音识别：
 * 1. 优先解析 RSS 官方 <podcast:transcript>（SRT / WebVTT / JSON），零转写成本且支持 60–120+ 分钟完整时间轴；
 * 2. 无官方文稿时使用 Workers AI Whisper 转写，支持 timeOffset / MP3 帧对齐分段续传；
 * 3. 若 Whisper 未返回 segments，诚实标记 timestampsUnaligned=true，不再伪造每句 4 秒假时间轴；
 * 4. 当客户端传入 skipTranslation=true 时立即返回英文字幕，与中文字幕流式翻译彻底解耦。
 */
import {
  audioMimeType,
  base64AudioPayload,
  base64AudioTooLarge,
  MAX_TRANSCRIPTION_AUDIO_BYTES as MAX_AUDIO_BYTES,
  TRANSCRIPTION_AUDIO_LIMIT_MESSAGE,
} from '../../../src/lib/podcast-audio'
import type { RemoteAsrCursor } from '../../../src/lib/podcast-audio'
import { completeMp3Frames } from '../../_lib/mp3-frames'
import type { CfPagesContext } from '../../_lib/cf-ai'
import {
  CF_WHISPER_MODEL,
  DEFAULT_GEMINI_MODEL,
  fetchPublicHttpUrl,
  extractJsonFromText,
  jsonResp,
  overEdgeRateLimit,
} from '../../_lib/cf-ai'
import { translatePodcastSentences } from '../../_lib/podcast-translation'
import { assessCaptionCoverage } from '../../_lib/caption-coverage'
import { parseOfficialTranscript, parseSrtOrVtt } from '../../_lib/transcript-parser'

interface TranscriptResult {
  sentences: Array<{ i: number; start: number; end: number; en: string; zh: string }>
  keywords: Array<{ term: string; def: string }>
}

const MAX_OFFICIAL_TRANSCRIPT_BYTES = 2 * 1024 * 1024
const FIRST_REMOTE_MP3_BYTES = 640 * 1024
const NEXT_REMOTE_MP3_BYTES = 3 * 1024 * 1024
const UPSTREAM_AUDIO_TIMEOUT_MS = 22_000
const WHISPER_TIMEOUT_MS = 20_000

function upstreamRateLimit(retryAfter = '5'): Response {
  const response = jsonResp({ error: '英文识别暂时受限，已保存进度，稍后继续', code: 'asr_rate_limited' }, 429)
  response.headers.set('Retry-After', retryAfter)
  return response
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * Find the first valid MPEG-1/2 Layer III frame sync header in a mid-stream MP3 slice
 * so Whisper never receives a corrupted half-frame at byte 0.
 */
export function findMp3FrameSyncOffset(bytes: Uint8Array): number {
  const limit = Math.min(bytes.length - 4, 32_768)
  for (let i = 0; i < limit; i++) {
    if (bytes[i] !== 0xff) continue
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    // 11-bit sync word (0xFFE0), valid MPEG version (!= 01), valid layer (!= 00), valid bitrate (!= 1111), valid sample rate (!= 11)
    if ((b1 & 0xe0) !== 0xe0) continue
    if ((b1 & 0x18) === 0x08) continue
    if ((b1 & 0x06) === 0x00) continue
    if ((b2 & 0xf0) === 0xf0 || (b2 & 0xf0) === 0x00) continue
    if ((b2 & 0x0c) === 0x0c) continue
    return i
  }
  return 0
}

async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      const slice = value.subarray(0, maxBytes - total)
      chunks.push(slice)
      total += slice.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  const { request, env } = context
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'transcribe', 16, 60)) {
    return jsonResp({ error: '转写请求过于频繁，请稍后再试' }, 429)
  }

  let audioBytes: Uint8Array | null = null
  let mimeType = 'audio/mpeg'
  let title = ''
  let partialClip = false
  let skipTranslation = false
  let timeOffset = 0
  let byteOffset = 0
  let nextByteOffset: number | undefined
  let remoteCursor: RemoteAsrCursor | undefined
  let remoteDuration = 0
  let receivedAudioSignal: AbortSignal | undefined
  let transcriptUrl = ''

  const contentType = request.headers.get('content-type') || ''
  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData()
      const file = form.get('audio')
      title = String(form.get('title') ?? '').slice(0, 140)
      skipTranslation = String(form.get('skipTranslation') ?? '') === 'true'
      timeOffset = Math.max(0, Number(form.get('timeOffset') ?? 0) || 0)
      if (!(file instanceof File)) {
        return jsonResp({ error: '请上传音频文件' }, 400)
      }
      if (file.size > MAX_AUDIO_BYTES) {
        return jsonResp({ error: TRANSCRIPTION_AUDIO_LIMIT_MESSAGE }, 413)
      }
      mimeType = file.type || 'audio/mpeg'
      audioBytes = new Uint8Array(await file.arrayBuffer())
    } else {
      const body = await request.json() as {
        audioUrl?: unknown
        audioBase64?: unknown
        mimeType?: unknown
        title?: unknown
        transcriptUrl?: unknown
        mediaDurationSec?: unknown
        skipTranslation?: unknown
        officialOnly?: unknown
        timeOffset?: unknown
        byteOffset?: unknown
        sourceSize?: unknown
        audioEtag?: unknown
        chunkSeconds?: unknown
      }
      title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : ''
      skipTranslation = body.skipTranslation === true
      timeOffset = typeof body.timeOffset === 'number' && Number.isFinite(body.timeOffset) && body.timeOffset > 0
        ? body.timeOffset
        : 0
      byteOffset = typeof body.byteOffset === 'number' && Number.isSafeInteger(body.byteOffset) && body.byteOffset > 0
        ? body.byteOffset
        : 0
      const officialOnly = body.officialOnly === true
      transcriptUrl = typeof body.transcriptUrl === 'string' ? body.transcriptUrl.trim() : ''

      let publisherMissing = !transcriptUrl
      // 1) Official RSS <podcast:transcript> takes precedence over Whisper ASR
      if (transcriptUrl && byteOffset === 0 && timeOffset === 0) {
        try {
          const officialRes = await fetchPublicHttpUrl(transcriptUrl, {
            headers: { 'User-Agent': 'DailyListeningPodcastClient/1.0' },
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
          }, env)
          if (officialRes.ok) {
            const officialText = await readTextLimited(officialRes, MAX_OFFICIAL_TRANSCRIPT_BYTES)
            const parsed = parseOfficialTranscript(
              officialText,
              officialRes.headers.get('content-type') || '',
              transcriptUrl,
            )
            if (parsed?.sentences.length) {
              const duration = typeof body.mediaDurationSec === 'number' ? body.mediaDurationSec : 0
              const lastTimestamp = parsed.sentences.reduce((last, row) => Math.max(last, row.start, row.end), 0)
              // Duration cannot align different edits. A substantial overrun is evidence this
              // file might refer to a different audio version: keep text, disable syncing.
              const timestampsUnaligned = parsed.timestampsUnaligned ||
                (Number.isFinite(duration) && duration > 0 && lastTimestamp > duration + Math.max(15, duration * 0.02))
              const captionCoverage = timestampsUnaligned ? undefined : assessCaptionCoverage(parsed.sentences, duration)
              const coveredSec = captionCoverage?.contiguousEndSec ?? 0
              const transcriptPartial = Boolean(captionCoverage && captionCoverage.state !== 'complete')
              const sourceMeta = { partialClip: false, timestampsUnaligned, coveredSec, transcriptPartial, captionCoverage, source: 'official' }
              if (skipTranslation) {
                return jsonResp({
                  sentences: parsed.sentences,
                  keywords: [],
                  ...sourceMeta,
                })
              }
              const translated = await translatePodcastSentences(env, parsed.sentences, {
                title,
                waitUntil: promise => context.waitUntil(promise),
              })
              return jsonResp({
                ...translated,
                ...sourceMeta,
              })
            }
          } else {
            publisherMissing = officialRes.status === 404 || officialRes.status === 410
            await officialRes.body?.cancel()
          }
        } catch {
          // Do not mistake transport/parser failures for evidence of a missing transcript.
        }
      }

      if (officialOnly) {
        return publisherMissing
          ? jsonResp({ error: '这期暂未找到发布方字幕', code: 'publisher_missing' }, 404)
          : jsonResp({ error: '发布方字幕暂时无法读取，可以重试原字幕；未启动 AI 识别', code: 'publisher_unavailable' }, 503)
      }

      if (typeof body.audioBase64 === 'string' && body.audioBase64) {
        const payload = base64AudioPayload(body.audioBase64)
        if (base64AudioTooLarge(payload)) return jsonResp({ error: TRANSCRIPTION_AUDIO_LIMIT_MESSAGE }, 413)
        const decoded = atob(payload)
        if (decoded.length > MAX_AUDIO_BYTES) return jsonResp({ error: TRANSCRIPTION_AUDIO_LIMIT_MESSAGE }, 413)
        audioBytes = Uint8Array.from(decoded, char => char.charCodeAt(0))
        mimeType = audioMimeType(body.mimeType)
      } else {
        const rawUrl = typeof body.audioUrl === 'string' ? body.audioUrl.trim() : ''
        if (!rawUrl) return jsonResp({ error: '请提供音频地址或本地音频文件' }, 400)
        // Small opening MP3 range reaches ASR without downloading many minutes of audio.
        // Preserve complete container headers for other audio formats.
        const progressiveMp3 = skipTranslation && (byteOffset > 0 || /\.mp3(?:$|[?#])/i.test(rawUrl))
        const targetSeconds = typeof body.chunkSeconds === 'number' && Number.isFinite(body.chunkSeconds)
          ? Math.min(90, Math.max(12, body.chunkSeconds))
          : byteOffset ? 60 : 30
        // Estimate a modest HTTP range from measured bytes/second only to
        // limit transfer. The actual ASR/time cursor is always frame-based.
        const nextReadBytes = Math.floor(byteOffset / Math.max(1, timeOffset) * targetSeconds * 1.3)
        const maxBytes = !progressiveMp3 ? MAX_AUDIO_BYTES : !byteOffset ? FIRST_REMOTE_MP3_BYTES
          : Math.max(128 * 1024, Math.min(NEXT_REMOTE_MP3_BYTES, nextReadBytes))
        const rangeEnd = byteOffset + maxBytes - 1
        const sourceSizeBefore = typeof body.sourceSize === 'number' && body.sourceSize > 0 ? body.sourceSize : undefined
        const etagBefore = typeof body.audioEtag === 'string' && body.audioEtag.length <= 200 ? body.audioEtag : undefined
        const audioTimeout = AbortSignal.timeout(UPSTREAM_AUDIO_TIMEOUT_MS)
        receivedAudioSignal = audioTimeout
        const upstream = await fetchPublicHttpUrl(rawUrl, {
          headers: {
            'User-Agent': 'DailyListeningPodcastClient/1.0',
            Range: `bytes=${byteOffset}-${rangeEnd}`,
          },
          signal: AbortSignal.any([request.signal, audioTimeout]),
        }, env)
        if (upstream.status === 429) return upstreamRateLimit(upstream.headers.get('Retry-After') ?? undefined)
        if (!upstream.ok) {
          return jsonResp({ error: `音频源拉取失败（HTTP ${upstream.status}）` }, 502)
        }
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(upstream.headers.get('content-range') ?? '')
        if ((byteOffset > 0 || upstream.status === 206) &&
          (upstream.status !== 206 || !range || Number(range[1]) !== byteOffset)) {
          await upstream.body?.cancel().catch(() => {})
          return jsonResp({ error: '音频源没有返回指定的分段，已保留已有字幕' }, 422)
        }
        const totalSize = range && range[3] !== '*' ? Number(range[3]) : Number(upstream.headers.get('content-length'))
        const sourceSize = Number.isFinite(totalSize) && totalSize > 0 && (range?.[3] !== '*') ? totalSize : undefined
        const etag = upstream.headers.get('etag')?.slice(0, 200)
        if ((sourceSizeBefore && sourceSize && sourceSizeBefore !== sourceSize) || (etagBefore && etag && etagBefore !== etag)) {
          await upstream.body?.cancel().catch(() => {})
          return jsonResp({ error: '播客音频版本发生变化，已保留原字幕，未混合不同时间轴' }, 409)
        }
        mimeType = audioMimeType(upstream.headers.get('content-type')?.split(';')[0].trim())
        if (byteOffset > 0 && mimeType !== 'audio/mpeg') {
          await upstream.body?.cancel().catch(() => {})
          return jsonResp({ error: '当前容器格式（非 MP3）暂不支持按字节分段续传，建议导出本地音频后转写' }, 422)
        }

        const stream = upstream.body?.getReader()
        if (!stream) return jsonResp({ error: '音频数据无效或为空' }, 400)
        const buffer = new Uint8Array(maxBytes)
        let offset = 0
        try {
          while (offset < maxBytes) {
            const { done, value } = await stream.read()
            if (done) break
            const chunk = value.subarray(0, maxBytes - offset)
            buffer.set(chunk, offset)
            offset += chunk.length
          }
        } finally {
          await stream.cancel().catch(() => {})
        }
        const slice = buffer.subarray(0, offset)
        const endPosition = byteOffset + offset
        partialClip = sourceSize ? endPosition < sourceSize : offset === maxBytes
        const cappedMp3 = skipTranslation && mimeType === 'audio/mpeg' && upstream.status === 206
        const frames = mimeType === 'audio/mpeg' ? completeMp3Frames(slice, cappedMp3 ? targetSeconds : undefined) : undefined
        if (partialClip && upstream.status !== 206) {
          return jsonResp({ error: '音频源不支持分段续传，已保留字幕。可导入有权限使用的本地音频。', code: 'asr_range_unsupported' }, 422)
        }
        if (frames) {
          audioBytes = slice.subarray(frames.start, frames.end)
          remoteDuration = frames.seconds
          // A capped frame window may stop before EOF even when a range reaches EOF.
          if (cappedMp3 && slice.length - frames.end > 2_048) partialClip = true
          if (partialClip && upstream.status === 206) {
            nextByteOffset = byteOffset + frames.end
            remoteCursor = {
              byteOffset: nextByteOffset,
              timeOffset: timeOffset + frames.seconds,
              sourceSize: sourceSize ?? sourceSizeBefore,
              etag: etag ?? etagBefore,
            }
          }
        } else if (partialClip || byteOffset > 0) {
          return jsonResp({ error: '无法校准这段音频的时间轴，已保留现有字幕' }, 422)
        } else {
          // A complete, short file can still be decoded by Whisper directly.
          audioBytes = slice
        }
      }
    }
  } catch (err) {
    if (receivedAudioSignal?.aborted) return jsonResp({ error: '音频源响应过慢，已保留现有字幕，请重试' }, 504)
    return jsonResp({ error: err instanceof Error ? err.message : '音频读取失败' }, 400)
  }

  if (!audioBytes || audioBytes.byteLength < 1024) {
    return jsonResp({ error: '音频数据无效或为空' }, 400)
  }

  // 旧部署兼容路径；内置 Ling 时优先使用 Whisper + Ling。
  if (!skipTranslation && (!env.LING_API_KEY || !env.AI) && env.GEMINI_API_KEY) {
    try {
      const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL
      const b64 = uint8ToBase64(audioBytes)
      const prompt = [
        title ? `播客标题：${title}` : '',
        '请仔细听译这段英文音频，按完整自然句切分，输出带精确秒级起止时间的英中双语字幕，并挑选 6~10 个高价值英语表达。',
        '必须只输出合法 JSON：',
        '{"sentences":[{"start":0.0,"end":4.5,"en":"...","zh":"..."}],"keywords":[{"term":"...","def":"中文释义"}]}',
      ].filter(Boolean).join('\n')

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              role: 'user',
              parts: [
                { inlineData: { mimeType, data: b64 } },
                { text: prompt },
              ],
            }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.15,
              maxOutputTokens: 8192,
            },
          }),
        },
      )
      if (res.ok) {
        const data = await res.json() as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
        }
        const rawText = data.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? ''
        const parsed = extractJsonFromText<TranscriptResult>(rawText)
        if (parsed?.sentences?.length) {
          const sentences = parsed.sentences
            .filter(s => s && typeof s.en === 'string' && s.en.trim())
            .map((s, idx) => {
              const start = Number((timeOffset + Math.max(0, Number(s.start) || 0)).toFixed(2))
              const rawEnd = Number(s.end)
              const end = Number((timeOffset + Math.max(Number(s.start) || 0, Number.isFinite(rawEnd) ? rawEnd : (Number(s.start) || 0))).toFixed(2))
              return {
                i: idx,
                start,
                end,
                en: s.en.trim(),
                zh: typeof s.zh === 'string' ? s.zh.trim() : '',
              }
            })
          const keywords = Array.isArray(parsed.keywords)
            ? parsed.keywords
              .filter(k => k && typeof k.term === 'string' && k.term.trim())
              .map(k => ({ term: k.term.trim(), def: String(k.def ?? '').trim() }))
            : []
          const coveredSec = sentences[sentences.length - 1]?.end ?? timeOffset
          return jsonResp({ sentences, keywords, partialClip, timestampsUnaligned: false, nextByteOffset, coveredSec })
        }
      }
    } catch {
      console.warn('Gemini transcribe failed, falling back to Workers AI Whisper')
    }
  }

  // 音频只交给 Whisper 识别；skipTranslation=true 时立即保存英文字幕，不再被翻译服务阻塞。
  if (!env.AI) {
    return jsonResp({ error: '音频识别服务暂不可用，请稍后重试' }, 503)
  }

  try {
    request.signal.throwIfAborted()
    let timeout: ReturnType<typeof setTimeout> | undefined
    const modelCall = env.AI.run(CF_WHISPER_MODEL, {
      audio: uint8ToBase64(audioBytes),
      language: 'en',
      task: 'transcribe',
    })
    const timeoutResult = Symbol('asr-timeout')
    const result = await Promise.race([modelCall, new Promise(resolve => {
      timeout = setTimeout(() => resolve(timeoutResult), WHISPER_TIMEOUT_MS)
    })]).finally(() => { if (timeout) clearTimeout(timeout) })
    if (result === timeoutResult) return jsonResp({ error: '英文识别暂时超时，已保留现有字幕，请重试', code: 'asr_inference_timeout' }, 504)
    const whisperOut = result as {
      text?: string
      vtt?: string
      segments?: Array<{ start?: number; end?: number; text?: string }>
    }

    const segments = (whisperOut.segments ?? []).filter(s =>
      typeof s.text === 'string' && s.text.trim() && typeof s.start === 'number' && Number.isFinite(s.start) &&
      typeof s.end === 'number' && Number.isFinite(s.end) && s.end > s.start,
    )
    const rawSegments = (segments.length ? segments : typeof whisperOut.vtt === 'string'
      ? parseSrtOrVtt(whisperOut.vtt).map(s => ({ start: s.start, end: s.end, text: s.en }))
      : []).filter(s => !remoteDuration || s.start! < remoteDuration)

    if (!rawSegments.length && !whisperOut.text?.trim() && !remoteDuration) {
      return jsonResp({ error: '未能从音频中识别出清晰英文语音' }, 422)
    }

    // Never fabricate fake 4-second timestamps when Whisper omits segment timings.
    const hasRealTimestamps = rawSegments.length > 0
    const timestampsUnaligned = !hasRealTimestamps && Boolean(whisperOut.text?.trim())

    const enList = rawSegments.length
      ? rawSegments.map((s, i) => {
        const localStart = typeof s.start === 'number' && Number.isFinite(s.start) ? Math.max(0, s.start) : 0
        const localEnd = typeof s.end === 'number' && Number.isFinite(s.end) ? Math.max(localStart, Math.min(s.end, remoteDuration || Infinity)) : localStart
        return {
          i,
          start: hasRealTimestamps ? Number((timeOffset + localStart).toFixed(2)) : Number(timeOffset.toFixed(2)),
          end: hasRealTimestamps ? Number((timeOffset + localEnd).toFixed(2)) : Number(timeOffset.toFixed(2)),
          en: (s.text ?? '').trim(),
        }
      })
      : (whisperOut.text ?? '').split(/(?<=[.!?])\s+/).filter(Boolean).map((en, i) => ({
        i,
        start: Number(timeOffset.toFixed(2)),
        end: Number(timeOffset.toFixed(2)),
        en: en.trim(),
      }))

    const coveredSec = remoteDuration ? timeOffset + remoteDuration
      : hasRealTimestamps ? (enList[enList.length - 1]?.end ?? timeOffset) : timeOffset

    if (skipTranslation) {
      return jsonResp({
        sentences: enList.map(s => ({ ...s, zh: '' })),
        keywords: [],
        partialClip,
        timestampsUnaligned,
        nextByteOffset,
        remoteCursor,
        coveredSec,
        source: 'asr',
      })
    }

    const translated = await translatePodcastSentences(env, enList, {
      title,
      waitUntil: promise => context.waitUntil(promise),
    })
    return jsonResp({ ...translated, partialClip, timestampsUnaligned, nextByteOffset, coveredSec, source: 'asr' })
  } catch (error) {
    // Workers AI bindings may expose a structured status on quota/rate errors.
    const typed = error as { status?: number; code?: number | string; message?: string } | null
    const code = Number(typed?.code) || Number(/^(?:AiError:\s*)?(3036|3040|3007):/m.exec(typed?.message ?? '')?.[1])
    if (code === 3036) return jsonResp({ error: '今日英文识别额度已用完，已保存字幕和进度，额度恢复后可继续', code: 'asr_quota_exhausted' }, 429)
    if (code === 3040 || typed?.status === 429) return upstreamRateLimit()
    if (code === 3007 || typed?.status === 408) {
      return jsonResp({ error: '英文识别暂时超时，已保留现有字幕，请重试', code: 'asr_inference_timeout' }, 504)
    }
    console.warn('Podcast transcription or translation could not complete')
    return jsonResp({ error: '音频识别或字幕翻译暂未完成，请稍后重试' }, 502)
  }
}
