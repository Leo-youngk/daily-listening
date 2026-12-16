/**
 * Cloudflare Pages Function: POST /api/ai/extract-vocab
 * 章节高价值词汇提取（排除已标熟词，自动用同源 ECDICT 分片补全音标与释义）
 */
import type { DictEntry, DictShard } from '../../../src/lib/lookup'
import { normalizeTerm, shardKey } from '../../../src/lib/lookup'
import type { CfPagesContext } from '../../_lib/cf-ai'
import { aiProfileErrorResponse, generateOfficialText, selectAiProfile } from '../../_lib/ai-profile'
import { extractJsonFromText, generateAiText, jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'

interface ExtractedItem {
  term: string
  lemma: string
  partOfSpeech: string
  meaning: string
  reason: string
  example: string
  phonetic?: string
}

async function loadDictEntries(context: CfPagesContext, terms: string[]): Promise<Map<string, DictEntry>> {
  const origin = new URL(context.request.url).origin
  const keys = new Set(terms.map(t => shardKey(normalizeTerm(t))))
  const map = new Map<string, DictEntry>()
  await Promise.all([...keys].map(async key => {
    try {
      const res = await context.env.ASSETS.fetch(`${origin}/dict/${key}.json`)
      if (!res.ok) return
      const shard = await res.json() as DictShard
      for (const [k, v] of Object.entries(shard.entries ?? {})) map.set(k, v)
    } catch {
      // ignore missing shard
    }
  }))
  return map
}

export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  let body: { text?: unknown; chapterTitle?: unknown; knownWords?: unknown; limit?: unknown }
  try {
    body = await context.request.json()
  } catch {
    return jsonResp({ error: '请求体不是合法 JSON' }, 400)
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
    return jsonResp({ error: '章节内容过短，无法提取词汇' }, 400)
  }

  const ip = context.request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (await overEdgeRateLimit(ip, 'extract-vocab', 20, 60)) {
    return jsonResp({ error: '请求过于频繁，请稍后再试' }, 429)
  }

  const profile = selectAiProfile(context.request, context.env)
  if (profile instanceof Response) return profile
  const systemPrompt = [
    '你是资深英语阅读与六级/雅思词汇教练。从用户提供的英文篇章中挑选最有学习价值的中高级实词或地道词组（跳过基础初中词汇）。',
    '只输出严格合法的 JSON 对象，格式：',
    '{"items":[{"term":"原文出现的词或短语","lemma":"词典原形","partOfSpeech":"词性","meaning":"本篇语境下的简明中文释义","reason":"15字以内说明为何值得学","example":"来自原文的简短例句"}]}',
  ].join('\n')

  const sampleKnown = [...knownSet].slice(0, 120).join(', ')
  const userPrompt = [
    chapterTitle ? `章节标题：${chapterTitle}` : '',
    `请精选 ${limit} 个最值得加入复习的高价值词汇或短语。`,
    sampleKnown ? `请尽量避开用户已熟悉的词：${sampleKnown}` : '',
    `正文内容：\n${text}`,
  ].filter(Boolean).join('\n\n')

  try {
    const raw = profile.kind === 'ling'
      ? await generateOfficialText(profile, systemPrompt, userPrompt, { maxTokens: 1600, json: true, signal: context.request.signal })
      : await generateAiText(context.env, systemPrompt, userPrompt, { maxTokens: 1600, jsonMode: true })
    const parsed = extractJsonFromText<{ items?: ExtractedItem[] }>(raw)
    const rawItems = Array.isArray(parsed?.items) ? parsed.items : []
    const cleaned = rawItems
      .filter(item => item && typeof item.term === 'string' && item.term.trim())
      .map(item => ({
        term: item.term.trim(),
        lemma: normalizeTerm(item.lemma || item.term),
        partOfSpeech: (item.partOfSpeech ?? '').trim(),
        meaning: (item.meaning ?? '').trim(),
        reason: (item.reason ?? '').trim(),
        example: (item.example ?? '').trim(),
      }))
      .filter(item => !knownSet.has(item.lemma) && !knownSet.has(normalizeTerm(item.term)))

    const dictEntries = await loadDictEntries(context, cleaned.flatMap(i => [i.lemma, i.term]))
    const enriched = cleaned.map(item => {
      const entry = dictEntries.get(item.lemma) ?? dictEntries.get(normalizeTerm(item.term))
      return {
        ...item,
        phonetic: entry?.ph ?? '',
        meaning: item.meaning || entry?.senses?.[0]?.zh || '',
      }
    })

    return jsonResp({ items: enriched })
  } catch (error) {
    return aiProfileErrorResponse(error, 'AI 提词失败，请重试')
  }
}
