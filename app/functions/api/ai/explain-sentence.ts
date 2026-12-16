/**
 * Cloudflare Pages Function: POST /api/ai/explain-sentence
 * 长难句语法拆解与中文意译（支持 SSE 流式输出 + JSON 输出；Gemini REST / Workers AI 自动双引擎）
 */
import { aiProfileErrorResponse, generateOfficialText, officialTextResponse, readCompatibleText, selectAiProfile } from '../../_lib/ai-profile'
import type { CfPagesContext } from '../../_lib/cf-ai'
import {
  DEFAULT_GEMINI_MODEL,
  generateAiText,
  getEdgeCache,
  jsonResp,
  overEdgeRateLimit,
  parseDelimitedExplanation,
} from '../../_lib/cf-ai'

const SYSTEM_PROMPT = [
  '你是顶级英文原版书与播客精读教练。请精准拆解用户给出的英文长难句，输出清晰、地道、简洁的中文讲解。',
  '必须严格按以下 5 个标签分段输出（不要输出 Markdown 代码块，不要输出额外寒暄）：',
  '[TRANSLATION]',
  '地道流畅的中文意译（1~2句）',
  '[BACKBONE]',
  '用一句极简的话标出句子主干（主语 + 核心谓语 + 宾语/表语）',
  '[CLAUSES]',
  '- 英文成分或从句原文 | 语法角色（如定语从句/状语/插入语/非谓语） | 一句大白话作用说明',
  '[PHRASES]',
  '- 高价值短语或搭配 | 本句地道含义',
  '[NUANCE]',
  '一句点破作者语气、修辞隐喻或母语者使用习惯（没有特殊语气则简述逻辑转折）',
].join('\n')

export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  const { request, env } = context
  let body: { sentence?: unknown; surroundingContext?: unknown; bookTitle?: unknown; stream?: unknown }
  try {
    body = await request.json()
  } catch {
    return jsonResp({ error: '请求体不是合法 JSON' }, 400)
  }

  const sentence = typeof body.sentence === 'string' ? body.sentence.trim().slice(0, 1200) : ''
  const surroundingContext = typeof body.surroundingContext === 'string' ? body.surroundingContext.trim().slice(0, 1800) : ''
  const bookTitle = typeof body.bookTitle === 'string' ? body.bookTitle.trim().slice(0, 140) : ''
  const wantStream = body.stream !== false

  if (!sentence || sentence.length < 4) {
    return jsonResp({ error: '请提供有效的英文句子' }, 400)
  }

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'explain', 40, 60)) {
    return jsonResp({ error: '请求过于频繁，请稍后再试' }, 429)
  }

  const profile = selectAiProfile(request, env)
  if (profile instanceof Response) return profile
  const origin = new URL(request.url).origin
  const cacheKey = new Request(`${origin}/__cf_explain/v3/${profile.kind === 'ling' ? encodeURIComponent(profile.model) : 'legacy'}/${encodeURIComponent(JSON.stringify([sentence, surroundingContext, bookTitle]))}`)
  const cache = getEdgeCache(context.env)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const cached = await hit.json() as { raw: string; parsed: ReturnType<typeof parseDelimitedExplanation> }
      if (wantStream) {
        const payload = `data: ${JSON.stringify({ type: 'delta', text: cached.raw })}\n\ndata: ${JSON.stringify({ type: 'done', parsed: cached.parsed })}\n\n`
        return new Response(payload, {
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' },
        })
      }
      return jsonResp({ parsed: cached.parsed })
    }
  }

  const userPrompt = [
    bookTitle ? `来源作品：${bookTitle}` : '',
    surroundingContext && surroundingContext !== sentence ? `上下文段落：${surroundingContext}` : '',
    `目标英文句子：${sentence}`,
  ].filter(Boolean).join('\n\n')

  const saveExplanation = (raw: string, parsed: ReturnType<typeof parseDelimitedExplanation>) => {
    if (cache) context.waitUntil(cache.put(cacheKey, jsonResp({ raw, parsed }, 200, 86400)))
  }
  const workersExplanation = async () => {
    const raw = profile.kind === 'ling'
      ? await generateOfficialText(profile, SYSTEM_PROMPT, userPrompt, { maxTokens: 1200, signal: request.signal })
      : await generateAiText(env, SYSTEM_PROMPT, userPrompt, { maxTokens: 1200, skipGemini: wantStream })
    const parsed = parseDelimitedExplanation(raw)
    if (!parsed.translation && !parsed.backbone) throw new Error('AI 未返回有效解析，请重试')
    saveExplanation(raw, parsed)
    return { raw, parsed }
  }

  if (wantStream && (profile.kind === 'ling' || env.GEMINI_API_KEY)) {
    const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL
    let upstream: Response | null = null
    if (profile.kind === 'ling') {
      try {
        upstream = await officialTextResponse(profile, SYSTEM_PROMPT, userPrompt, {
          maxTokens: 1200, signal: request.signal, stream: true,
        })
      } catch (error) {
        return aiProfileErrorResponse(error, '百灵官方解析失败，请重试')
      }
    } else upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY! },
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { maxOutputTokens: 1200, temperature: 0.2 },
        }),
      },
    ).catch(() => null)

    if (upstream?.ok && upstream.body) {
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()
      let fullText = ''
      let buffer = ''

      const stream = new ReadableStream({
        async start(controller) {
          const reader = upstream.body!.getReader()
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              const lines = buffer.split('\n')
              buffer = lines.pop() ?? ''
              for (const line of lines) {
                if (!line.startsWith('data:')) continue
                const rawJson = line.slice(5).trim()
                if (!rawJson || rawJson === '[DONE]') continue
                try {
                  const chunk = JSON.parse(rawJson) as {
                    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
                  }
                  const delta = profile.kind === 'ling' ? readCompatibleText(chunk) : chunk.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? ''
                  if (delta) {
                    fullText += delta
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'delta', text: delta })}\n\n`))
                  }
                } catch {
                  // ignore partial chunk
                }
              }
            }
            const parsed = parseDelimitedExplanation(fullText)
            if (!parsed.translation && !parsed.backbone) throw new Error('Gemini 未返回有效解析')
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', parsed })}\n\n`))
            saveExplanation(fullText, parsed)
          } catch {
            try {
              if (profile.kind === 'ling') throw new Error('百灵官方没有返回有效解析')
              if (!request.signal.aborted) {
                const { parsed } = await workersExplanation()
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', parsed })}\n\n`))
              }
            } catch {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'error', error: 'AI 暂不可用，请稍后重试' })}\n\n`))
            }
          } finally {
            controller.close()
          }
        },
      })

      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        },
      })
    }
  }

  try {
    const { raw: fullText, parsed } = await workersExplanation()
    if (wantStream) {
      const payload = `data: ${JSON.stringify({ type: 'delta', text: fullText })}\n\ndata: ${JSON.stringify({ type: 'done', parsed })}\n\n`
      return new Response(payload, {
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' },
      })
    }
    return jsonResp({ parsed })
  } catch (error) {
    return aiProfileErrorResponse(error, 'AI 解析失败，请重试')
  }
}
