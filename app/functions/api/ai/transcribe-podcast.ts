/**
 * Cloudflare Pages Function: POST /api/ai/transcribe-podcast
 * 播客双语字幕与时间轴自动生成：
 * - 若配置 GEMINI_API_KEY：使用 Gemini 多模态一步完成音频听译与中英时间轴对齐
 * - 否则自动使用 Cloudflare Workers AI Whisper (`@cf/openai/whisper-large-v3-turbo`) 转写 + Llama 3.3 双语对齐
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import {
  CF_WHISPER_MODEL,
  DEFAULT_GEMINI_MODEL,
  assertPublicHttpUrl,
  extractJsonFromText,
  generateAiText,
  jsonResp,
  overEdgeRateLimit,
} from '../../_lib/cf-ai'

const MAX_AUDIO_BYTES = 14 * 1024 * 1024 // 14 MB (Workers 内存安全上限)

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
        return jsonResp({ error: '单次 AI 听译音频超过 14MB，请使用较短片段或外链' }, 413)
      }
      mimeType = file.type || 'audio/mpeg'
      audioBytes = new Uint8Array(await file.arrayBuffer())
    } else {
      const body = await request.json() as { audioUrl?: unknown; title?: unknown }
      const rawUrl = typeof body.audioUrl === 'string' ? body.audioUrl.trim() : ''
      title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : ''
      if (!rawUrl) return jsonResp({ error: '缺少 audioUrl' }, 400)
      const safeUrl = assertPublicHttpUrl(rawUrl)
      const upstream = await fetch(safeUrl.toString(), {
        headers: {
          'User-Agent': 'DailyListeningPodcastClient/1.0',
          Range: `bytes=0-${MAX_AUDIO_BYTES - 1}`,
        },
        redirect: 'follow',
      })
      if (!upstream.ok && upstream.status !== 206) {
        return jsonResp({ error: `音频源拉取失败（HTTP ${upstream.status}）` }, 502)
      }
      mimeType = (upstream.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim()
      const buf = new Uint8Array(await upstream.arrayBuffer())
      audioBytes = buf.byteLength > MAX_AUDIO_BYTES ? buf.subarray(0, MAX_AUDIO_BYTES) : buf
    }
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : '音频读取失败' }, 400)
  }

  if (!audioBytes || audioBytes.byteLength < 1024) {
    return jsonResp({ error: '音频数据无效或为空' }, 400)
  }

  // 引擎 1：Gemini 多模态直接听译（推荐，支持自然中英对齐与重点词提取）
  if (env.GEMINI_API_KEY) {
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
          return jsonResp({ sentences, keywords })
        }
      }
    } catch (err) {
      console.error('Gemini transcribe failed, falling back to Workers AI Whisper', err)
    }
  }

  // 引擎 2：Cloudflare Workers AI Whisper + Llama 3.3 双语对齐（零外部 Key 开箱即用）
  if (!env.AI) {
    return jsonResp({ error: '未配置 Workers AI 或 GEMINI_API_KEY，请参考 CLOUDFLARE_DEPLOY.md' }, 503)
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
      .slice(0, 120)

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

    // 用 Llama 3.3 批量翻译为地道中文并提取重点词
    const translatePrompt = JSON.stringify(enList.map(s => ({ i: s.i, en: s.en })))
    const aiOut = await generateAiText(
      env,
      '你是英语播客字幕翻译助手。请将输入数组中的每句英文翻译为自然简洁的中文，并挑选 6 个核心英语词汇。只输出合法 JSON：{"zh":["第0句中文","第1句中文",...],"keywords":[{"term":"...","def":"中文释义"}]}',
      translatePrompt,
      { maxTokens: 3200, jsonMode: true },
    )
    const aligned = extractJsonFromText<{ zh?: string[]; keywords?: Array<{ term: string; def: string }> }>(aiOut)
    const sentences = enList.map((s, idx) => ({
      ...s,
      zh: typeof aligned?.zh?.[idx] === 'string' ? aligned.zh[idx].trim() : '',
    }))
    const keywords = Array.isArray(aligned?.keywords)
      ? aligned.keywords.filter(k => k?.term).map(k => ({ term: String(k.term), def: String(k.def ?? '') }))
      : []

    return jsonResp({ sentences, keywords })
  } catch (err) {
    return jsonResp({ error: err instanceof Error ? err.message : 'AI 转写失败，请重试' }, 502)
  }
}
