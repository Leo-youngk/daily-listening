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
import { parseOfficialTranscript } from '../../_lib/transcript-parser'

interface TranscriptResult {
  sentences: Array<{ i: number; start: number; end: number; en: string; zh: string }>
  keywords: Array<{ term: string; def: string }>
}

const MAX_OFFICIAL_TRANSCRIPT_BYTES = 2 * 1024 * 1024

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
        skipTranslation?: unknown
        timeOffset?: unknown
        byteOffset?: unknown
      }
      title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : ''
      skipTranslation = body.skipTranslation === true
      timeOffset = typeof body.timeOffset === 'number' && Number.isFinite(body.timeOffset) && body.timeOffset > 0
        ? body.timeOffset
        : 0
      byteOffset = typeof body.byteOffset === 'number' && Number.isInteger(body.byteOffset) && body.byteOffset > 0
        ? body.byteOffset
        : 0
      transcriptUrl = typeof body.transcriptUrl === 'string' ? body.transcriptUrl.trim() : ''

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
              const coveredSec = parsed.timestampsUnaligned
                ? 0
                : parsed.sentences[parsed.sentences.length - 1]?.end ?? 0
              if (skipTranslation) {
                return jsonResp({
                  sentences: parsed.sentences,
                  keywords: [],
                  partialClip: false,
                  timestampsUnaligned: parsed.timestampsUnaligned,
                  coveredSec,
                  source: 'official',
                })
              }
              const translated = await translatePodcastSentences(env, parsed.sentences, {
                title,
                waitUntil: promise => context.waitUntil(promise),
              })
              return jsonResp({
                ...translated,
                partialClip: false,
                timestampsUnaligned: parsed.timestampsUnaligned,
                coveredSec,
                source: 'official',
              })
            }
          }
        } catch {
          // Official transcript unavailable or malformed; continue cleanly to ASR fallback
        }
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
        const rangeEnd = byteOffset + MAX_AUDIO_BYTES - 1
        const upstream = await fetchPublicHttpUrl(rawUrl, {
          headers: {
            'User-Agent': 'DailyListeningPodcastClient/1.0',
            Range: `bytes=${byteOffset}-${rangeEnd}`,
          },
          signal: request.signal,
        }, env)
        if (!upstream.ok) {
          return jsonResp({ error: `音频源拉取失败（HTTP ${upstream.status}）` }, 502)
        }
        if (byteOffset > 0 && upstream.status !== 206) {
          return jsonResp({ error: '该音频源不支持分段续传（未返回 Range 分片）' }, 422)
        }
        mimeType = audioMimeType(upstream.headers.get('content-type')?.split(';')[0].trim())
        if (byteOffset > 0 && mimeType !== 'audio/mpeg') {
          return jsonResp({ error: '当前容器格式（非 MP3）暂不支持按字节分段续传，建议导出本地音频后转写' }, 422)
        }

        const stream = upstream.body?.getReader()
        if (!stream) return jsonResp({ error: '音频数据无效或为空' }, 400)
        const buffer = new Uint8Array(MAX_AUDIO_BYTES)
        let offset = 0
        try {
          while (offset < MAX_AUDIO_BYTES) {
            const { done, value } = await stream.read()
            if (done) break
            const chunk = value.subarray(0, MAX_AUDIO_BYTES - offset)
            buffer.set(chunk, offset)
            offset += chunk.length
          }
        } finally {
          await stream.cancel().catch(() => {})
        }
        let slice = buffer.subarray(0, offset)
        if (byteOffset > 0 && mimeType === 'audio/mpeg') {
          const syncOffset = findMp3FrameSyncOffset(slice)
          if (syncOffset > 0 && syncOffset < slice.byteLength - 1024) {
            slice = slice.subarray(syncOffset)
          }
        }
        audioBytes = slice

        const contentRangeTotal = Number(upstream.headers.get('content-range')?.split('/')[1])
        const contentLength = Number(upstream.headers.get('content-length'))
        const sourceSize = Number.isFinite(contentRangeTotal) && contentRangeTotal > 0
          ? contentRangeTotal
          : (byteOffset === 0 && Number.isFinite(contentLength) ? contentLength : 0)
        const endPosition = byteOffset + offset
        partialClip = (sourceSize > 0 && endPosition < sourceSize) || (!sourceSize && offset === MAX_AUDIO_BYTES)
        if (partialClip && mimeType === 'audio/mpeg' && offset >= 4096) {
          nextByteOffset = endPosition
        }
      }
    }
  } catch (err) {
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
    const whisperOut = await env.AI.run(CF_WHISPER_MODEL, {
      audio: uint8ToBase64(audioBytes),
      language: 'en',
      task: 'transcribe',
    }) as {
      text?: string
      segments?: Array<{ start?: number; end?: number; text?: string }>
    }

    const rawSegments = (whisperOut.segments ?? [])
      .filter(s => typeof s.text === 'string' && s.text.trim())

    if (!rawSegments.length && !whisperOut.text?.trim()) {
      return jsonResp({ error: '未能从音频中识别出清晰英文语音' }, 422)
    }

    // Never fabricate fake 4-second timestamps when Whisper omits segment timings.
    const hasRealTimestamps = rawSegments.some(s => typeof s.start === 'number' && Number.isFinite(s.start))
    const timestampsUnaligned = !hasRealTimestamps

    const enList = rawSegments.length
      ? rawSegments.map((s, i) => {
        const localStart = typeof s.start === 'number' && Number.isFinite(s.start) ? Math.max(0, s.start) : 0
        const localEnd = typeof s.end === 'number' && Number.isFinite(s.end) ? Math.max(localStart, s.end) : localStart
        return {
          i,
          start: hasRealTimestamps ? Number((timeOffset + localStart).toFixed(2)) : Number(timeOffset.toFixed(2)),
          end: hasRealTimestamps ? Number((timeOffset + localEnd).toFixed(2)) : Number(timeOffset.toFixed(2)),
          en: (s.text ?? '').trim(),
        }
      })
      : whisperOut.text!.split(/(?<=[.!?])\s+/).filter(Boolean).map((en, i) => ({
        i,
        start: Number(timeOffset.toFixed(2)),
        end: Number(timeOffset.toFixed(2)),
        en: en.trim(),
      }))

    const coveredSec = hasRealTimestamps
      ? (enList[enList.length - 1]?.end ?? timeOffset)
      : timeOffset

    if (skipTranslation) {
      return jsonResp({
        sentences: enList.map(s => ({ ...s, zh: '' })),
        keywords: [],
        partialClip,
        timestampsUnaligned,
        nextByteOffset,
        coveredSec,
        source: 'asr',
      })
    }

    const translated = await translatePodcastSentences(env, enList, {
      title,
      waitUntil: promise => context.waitUntil(promise),
    })
    return jsonResp({ ...translated, partialClip, timestampsUnaligned, nextByteOffset, coveredSec, source: 'asr' })
  } catch {
    console.warn('Podcast transcription or translation could not complete')
    return jsonResp({ error: '音频识别或字幕翻译暂未完成，请稍后重试' }, 502)
  }
}
