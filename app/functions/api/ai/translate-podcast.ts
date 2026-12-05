import type { CfPagesContext } from '../../_lib/cf-ai'
import { jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'
import { parsePodcastTranslationInput, translatePodcastSentences } from '../../_lib/podcast-translation'

/** Translate an existing transcript without fetching audio or running speech recognition again. */
export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  const ip = context.request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'translate-podcast', 30, 60)) {
    return jsonResp({ error: '翻译请求过于频繁，请稍后再试' }, 429)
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
  try {
    return jsonResp(await translatePodcastSentences(context.env, input.sentences, {
      title: input.title, includeKeywords: input.includeKeywords, waitUntil: promise => context.waitUntil(promise),
    }))
  } catch {
    return jsonResp({ error: '字幕翻译暂时未完成，请稍后重试' }, 502)
  }
}
