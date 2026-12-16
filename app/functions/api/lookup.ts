/**
 * 上下文判义接口：把整句原文连同点击位置一起送进 Workers AI，
 * 判断被点击的词在本句里的真实含义，并识别它是否属于某个固定词组。
 *
 * 义项、音标一律来自本地 ECDICT 分片（/dict/*.json），模型只负责"选哪一条 + 本句解释"，
 * 模型失败时降级为纯词典义项，并在 source 字段明确标出，不伪装成上下文翻译。
 */
import type { DictEntry, DictShard, LookupRequest, LookupResult } from '../../src/lib/lookup'
import {
  LOOKUP_CACHE_VERSION,
  normalizeTerm,
  phraseCandidates,
  shardKey,
  tokenizeSentence,
} from '../../src/lib/lookup'

import { generateOfficialText, selectAiProfile } from '../_lib/ai-profile'
import type { CfPagesContext, CfEnv } from '../_lib/cf-ai'
import { CF_TEXT_MODEL, extractJsonFromText, generateGeminiText, getEdgeCache, jsonResp, overEdgeRateLimit } from '../_lib/cf-ai'

const BACKUP_MODEL = '@cf/meta/llama-3.1-8b-instruct'
const RATE_LIMIT = 30
const RATE_WINDOW_SECONDS = 60
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30
const MAX_SENTENCE_LENGTH = 600

const SYSTEM_PROMPT = [
  '你是英语词义消歧助手。给定一句英文原文和其中被点击的一个词，判断它在这句话里的真实含义。',
  '规则：',
  '1. 如果被点击的词与相邻词构成短语动词、固定搭配或习语，term 必须是完整词组；否则 term 就是被点击的词本身。',
  '2. term 只能从给出的候选列表里选，不要自创。',
  '3. lemma 是 term 的词典原形。',
  '4. partOfSpeech 用英文词性标签：verb / noun / adjective / adverb / phrasal verb / idiom / preposition / conjunction 之一。',
  '5. contextMeaning 是该词在本句中的中文释义，简短，可用分号分隔近义表达；不要翻译整句。',
  '6. explanation 用一句中文说明它在本句里为什么是这个意思。',
  '7. 词典候选可能缺少现代义项，仍应按照英文上下文给出正确的本句义。',
  '只输出一个 JSON 对象，例如 {"term":"turn out","lemma":"turn out","partOfSpeech":"phrasal verb","contextMeaning":"结果是","explanation":"这里说的是事情的结果"}。',
].join('\n')

async function loadShards(env: CfEnv, origin: string, keys: Set<string>): Promise<Map<string, DictEntry>> {
  const merged = new Map<string, DictEntry>()
  await Promise.all([...keys].map(async key => {
    try {
      const res = await env.ASSETS.fetch(`${origin}/dict/${key}.json`)
      if (!res.ok) return
      const shard = await res.json() as DictShard
      for (const [term, entry] of Object.entries(shard.entries ?? {})) merged.set(term, entry)
    } catch {
      // 分片缺失只影响候选丰富度，不影响主流程
    }
  }))
  return merged
}

function pickDictEntry(entries: Map<string, DictEntry>, term: string): DictEntry | undefined {
  return entries.get(normalizeTerm(term)) ?? entries.get(term.toLowerCase())
}

function compactMeaning(value: string): string {
  return value.trim().replace(/[，,；;、\s]+/g, '')
}

function toOtherMeanings(contextMeaning: string, ...entries: (DictEntry | undefined)[]) {
  const context = compactMeaning(contextMeaning)
  const seen = new Set<string>()
  const meanings: { partOfSpeech: string; zh: string }[] = []

  for (const entry of entries) {
    for (const sense of entry?.senses ?? []) {
      const zh = sense.zh.trim()
      const compact = compactMeaning(zh)
      if (!compact || (context && (context.includes(compact) || compact.includes(context)))) continue
      const partOfSpeech = sense.pos.replace(/\.$/, '')
      const key = `${partOfSpeech}|${compact}`
      if (seen.has(key)) continue
      seen.add(key)
      meanings.push({ partOfSpeech, zh })
      if (meanings.length >= 6) return meanings
    }
  }
  return meanings
}

function dictionaryFallback(word: string, known: string[], entries: Map<string, DictEntry>): LookupResult {
  const term = known.find(candidate => candidate.includes(' ') && entries.has(candidate)) ?? word
  const entry = pickDictEntry(entries, term)
  return {
    term,
    lemma: entry?.lemma ?? term,
    phonetic: entry?.ph ?? '',
    partOfSpeech: entry?.senses[0]?.pos.replace(/\.$/, '') ?? '',
    contextMeaning: '',
    explanation: '',
    otherMeanings: toOtherMeanings('', entry, pickDictEntry(entries, word)),
    source: 'dictionary',
  }
}

function parseModelOutput(raw: unknown, allowed: Set<string>) {
  const result = raw as { response?: unknown; choices?: { message?: { content?: string } }[] }
  for (const output of [result?.response, result?.choices?.[0]?.message?.content, raw]) {
    const payload = typeof output === 'string'
      ? extractJsonFromText<Record<string, unknown>>(output.slice(Math.max(0, output.indexOf('{'))))
      : output
    if (!payload || typeof payload !== 'object') continue
    const data = payload as Record<string, unknown>
    const termText = Array.isArray(data.term) && data.term.every(part => typeof part === 'string')
      ? data.term.join(' ')
      : data.term
    const term = normalizeTerm(typeof termText === 'string' ? termText.trim().replace(/\s+/g, ' ') : '')
    const contextMeaning = typeof data.contextMeaning === 'string' ? data.contextMeaning.trim() : ''
    if (!allowed.has(term) || !contextMeaning) continue
    return {
      term,
      contextMeaning,
      lemma: typeof data.lemma === 'string' ? normalizeTerm(data.lemma.trim()) : '',
      partOfSpeech: typeof data.partOfSpeech === 'string' ? data.partOfSpeech.trim() : '',
      explanation: typeof data.explanation === 'string' ? data.explanation.trim() : '',
    }
  }
  return null
}

export const onRequestPost = async (context: CfPagesContext): Promise<Response> => {
  const { request, env } = context
  let body: LookupRequest
  try {
    body = await request.json() as LookupRequest
  } catch {
    return jsonResp({ error: '请求体不是合法 JSON' }, 400)
  }

  const sentence = typeof body.sentence === 'string' ? body.sentence.slice(0, MAX_SENTENCE_LENGTH) : ''
  const word = normalizeTerm(typeof body.word === 'string' ? body.word : '')
  const tokens = tokenizeSentence(sentence).map(t => normalizeTerm(t.text))
  let wordIndex = Number.isInteger(body.wordIndex) ? body.wordIndex : -1
  if (tokens[wordIndex] !== word) wordIndex = tokens.indexOf(word)

  if (!word || !sentence || wordIndex < 0) {
    return jsonResp({ error: '缺少 word / sentence，或 word 不在 sentence 中' }, 400)
  }

  const profile = selectAiProfile(request, env)
  if (profile instanceof Response) return profile
  const origin = new URL(request.url).origin
  const candidates = phraseCandidates(tokens, wordIndex)
  const entries = await loadShards(env, origin, new Set(candidates.map(shardKey)))
  const known = candidates.filter(c => entries.has(c))
  if (!known.includes(word)) known.push(word)

  const cacheKey = new Request(
    `${origin}/__lookup/${LOOKUP_CACHE_VERSION}/${profile.kind === 'ling' ? encodeURIComponent(profile.model) : 'legacy'}/${encodeURIComponent(word)}/${wordIndex}/${encodeURIComponent(sentence)}`,
  )
  const cache = getEdgeCache(context.env)
  const cached = await cache?.match(cacheKey)
  if (cached) return cached

  if (await overEdgeRateLimit(request.headers.get('CF-Connecting-IP') ?? 'unknown', 'lookup', RATE_LIMIT, RATE_WINDOW_SECONDS)) {
    return jsonResp({ ...dictionaryFallback(word, known, entries), reason: 'rate-limited' }, 429)
  }

  const userPrompt = [
    `英文原句：${sentence}`,
    body.sentenceZh ? `参考中文字幕：${body.sentenceZh}` : '',
    `被点击的词：${word}（句中第 ${wordIndex} 个词，从 0 开始计数）`,
    '候选 term（只能从中选一个）：',
    JSON.stringify(known),
  ].filter(Boolean).join('\n')

  const allowed = new Set(known)
  const modelText = profile.kind === 'ling'
    ? await generateOfficialText(profile, SYSTEM_PROMPT, userPrompt, {
      maxTokens: 600, json: true, signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
    }).catch(() => '')
    : await generateGeminiText(env, SYSTEM_PROMPT, userPrompt, { maxTokens: 600, jsonMode: true, timeoutMs: 5000 })
  let parsed = parseModelOutput({ response: modelText }, allowed)
  if (!parsed && profile.kind === 'legacy' && env.AI) {
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ]
    for (const model of [CF_TEXT_MODEL, BACKUP_MODEL]) {
      try {
        const raw = await env.AI.run(model, {
          messages,
          max_tokens: 400,
          temperature: 0.1,
        })
        parsed = parseModelOutput(raw, allowed)
        if (parsed) break
        console.warn('lookup model returned an invalid response', { model, outputType: typeof raw })
      } catch {
        console.warn('lookup model could not complete', { model })
      }
    }
  }

  if (!parsed) {
    return jsonResp({ ...dictionaryFallback(word, known, entries), reason: 'ai-unavailable' })
  }

  const { term } = parsed
  const entry = pickDictEntry(entries, term)
  const wordEntry = pickDictEntry(entries, word)
  const result: LookupResult = {
    term,
    lemma: normalizeTerm(parsed.lemma || entry?.lemma || term),
    phonetic: entry?.ph ?? '',
    partOfSpeech: parsed.partOfSpeech ?? '',
    contextMeaning: parsed.contextMeaning,
    explanation: parsed.explanation ?? '',
    // 词组只有一个义项时，继续补充被点击单词的常见义项，避免面板只剩一条结果。
    otherMeanings: toOtherMeanings(parsed.contextMeaning, entry, wordEntry),
    source: 'ai',
  }

  const response = jsonResp(result, 200, CACHE_TTL_SECONDS)
  // waitUntil 是平台方法，必须保留 context 作为调用者，否则可能丢失 this 绑定。
  if (cache) context.waitUntil(cache.put(cacheKey, response.clone()))
  return response
}
