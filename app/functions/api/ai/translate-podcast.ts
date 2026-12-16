import type { CfPagesContext } from '../../_lib/cf-ai'
import { jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'
import { aiProfileErrorResponse, selectAiProfile, selectTranslationEnv } from '../../_lib/ai-profile'
import {
  createTranslationEventStream,
  parsePodcastTranslationInput,
  translatePodcastSentences,
} from '../../_lib/podcast-translation'

/**
 * POST /api/ai/translate-podcast
 * Translate an existing transcript without fetching audio or running ASR again.
 * - `stream: true` (or Accept: text/event-stream): returns real incremental SSE events
 *   (`start`, `sentence`, `progress`, `retry`, `error`, `done`) as each line completes.
 * - `stream: false` (default): returns full JSON response for backward compatibility.
 */
export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  const ip = context.request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'translate-podcast', 60, 60)) {
    return new Response(JSON.stringify({ error: '翻译请求过于频繁，请稍后再试' }), {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '5',
      },
    })
  }
  let input: ReturnType<typeof parsePodcastTranslationInput>
  try {
    input = parsePodcastTranslationInput(await context.request.json())
  } catch {
    return jsonResp({ error: '请提供有效的英文字幕与时间轴' }, 400)
  }
  if (input.sentences.length > 96) {
    return jsonResp({ error: '字幕较长，请刷新应用后分组翻译' }, 413)
  }

  const profile = selectAiProfile(context.request, context.env)
  if (profile instanceof Response) return profile
  const env = selectTranslationEnv(context.env, profile)
  const wantsStream = input.stream || context.request.headers.get('accept')?.includes('text/event-stream')
  if (wantsStream) {
    return createTranslationEventStream(env, input, {
      signal: context.request.signal,
      waitUntil: promise => context.waitUntil(promise),
    })
  }

  try {
    return jsonResp(await translatePodcastSentences(env, input.sentences, {
      title: input.title,
      includeKeywords: input.includeKeywords,
      cacheable: input.cacheable,
      signal: context.request.signal,
      waitUntil: promise => context.waitUntil(promise),
    }))
  } catch (error) {
    return aiProfileErrorResponse(error, '字幕翻译暂时未完成，请稍后重试')
  }
}
