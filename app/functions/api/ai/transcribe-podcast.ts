/**
 * Cloudflare Pages Function: POST /api/ai/transcribe-podcast
 * 播客双语字幕与时间轴自动生成：
 * - 内置 Ling-3.1-flash：Workers AI Whisper 转写，Ling 分批翻译
 * - 保留未配置 Ling 时的 Gemini / Workers AI 兼容路径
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
  assertPublicHttpUrl,
  extractJsonFromText,
  jsonResp,
  overEdgeRateLimit,
} from '../../_lib/cf-ai'
import { translatePodcastSentences } from '../../_lib/podcast-translation'

interface TranscriptResult {
  sentences: Array<{ i: number; start: number; end: number; en: string; zh: string }>
  keywords: Array<{ term: string; def: string }>
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  const { request, env } = context
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'transcribe', 8, 60)) {
    return jsonResp({ error: '转写请求过于频繁，请稍后再试' }, 429)
  }

  let audioBytes: Uint8Array | null = null
  let mimeType = 'audio/mpeg'
  let title = ''
  let partialClip = false

  const contentType = request.headers.get('content-type') || ''
  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData()
      const file = form.get('audio')
      title = String(form.get('title') ?? '').slice(0, 140)
      if (!(file instanceof File)) {
        return jsonResp({ error: '请上传音频文件' }, 400)
      }
      if (file.size > MAX_AUDIO_BYTES) {
        return jsonResp({ error: TRANSCRIPTION_AUDIO_LIMIT_MESSAGE }, 413)
      }
      mimeType = file.type || 'audio/mpeg'
      audioBytes = new Uint8Array(await file.arrayBuffer())
    } else {
      const body = await request.json() as { audioUrl?: unknown; audioBase64?: unknown; mimeType?: unknown; title?: unknown }
      title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : ''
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
        const safeUrl = assertPublicHttpUrl(rawUrl)
        const upstream = await fetch(safeUrl.toString(), {
          headers: {
            'User-Agent': 'DailyListeningPodcastClient/1.0',
            Range: `bytes=0-${MAX_AUDIO_BYTES - 1}`,
          },
          redirect: 'follow',
        })
        if (!upstream.ok) {
          return jsonResp({ error: `音频源拉取失败（HTTP ${upstream.status}）` }, 502)
        }
        mimeType = audioMimeType(upstream.headers.get('content-type')?.split(';')[0].trim())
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
        audioBytes = buffer.subarray(0, offset)
        const sourceSize = Number(upstream.headers.get('content-range')?.split('/')[1]
          ?? upstream.headers.get('content-length'))
        partialClip = sourceSize > offset || (!sourceSize && offset === MAX_AUDIO_BYTES)
      }
    }
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : '音频读取失败' }, 400)
  }

  if (!audioBytes || audioBytes.byteLength < 1024) {
    return jsonResp({ error: '音频数据无效或为空' }, 400)
  }

  // 旧部署兼容路径；内置 Ling 时优先使用 Whisper + Ling。
  if (!env.LING_API_KEY && env.GEMINI_API_KEY) {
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
            .map((s, idx) => ({
              i: idx,
              start: Math.max(0, Number(s.start) || 0),
              end: Math.max(Number(s.start) || 0, Number(s.end) || (Number(s.start) || 0) + 3),
              en: s.en.trim(),
              zh: typeof s.zh === 'string' ? s.zh.trim() : '',
            }))
          const keywords = Array.isArray(parsed.keywords)
            ? parsed.keywords
              .filter(k => k && typeof k.term === 'string' && k.term.trim())
              .map(k => ({ term: k.term.trim(), def: String(k.def ?? '').trim() }))
            : []
          return jsonResp({ sentences, keywords, partialClip })
        }
      }
    } catch {
      console.warn('Gemini transcribe failed, falling back to Workers AI Whisper')
    }
  }

  // 音频只交给 Whisper 识别，英文字幕再分批翻译。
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

    const enList = rawSegments.length
      ? rawSegments.map((s, i) => ({
        i,
        start: Number((s.start ?? i * 4).toFixed(2)),
        end: Number((s.end ?? (s.start ?? i * 4) + 3.5).toFixed(2)),
        en: (s.text ?? '').trim(),
      }))
      : whisperOut.text!.split(/(?<=[.!?])\s+/).filter(Boolean).map((en, i) => ({
        i,
        start: i * 4,
        end: (i + 1) * 4,
        en: en.trim(),
      }))

    const translated = await translatePodcastSentences(env, enList, {
      title,
      waitUntil: promise => context.waitUntil(promise),
    })
    return jsonResp({ ...translated, partialClip })
  } catch {
    console.warn('Podcast transcription or translation could not complete')
    return jsonResp({ error: '音频识别或字幕翻译暂未完成，请稍后重试' }, 502)
  }
}
