/**
 * 查词的两层缓存：
 *   1. 基础词典 —— /dict/<分片>.json?v=<版本>，只覆盖本语料，节目换代或 ECDICT 升级时整体更换。
 *      Pages 上 /dict/* 是一年 immutable，地址必须带版本号，否则老用户会一直拿到旧分片。
 *   导入内容的库外词从完整 ECDICT 静态分片补齐，查询无需模型。
 *   2. 上下文判义 —— 按 词条 + 词序 + 整句哈希 + 模型版本 缓存，同一个词在不同句子里互不复用。
 * 失败结果一律不写长期缓存。
 */
import { aiRequestHeaders, loadAiProfile } from './ai-settings'
import type { DictEntry, DictShard, LookupRequest, LookupResult } from './lookup'
import {
  contextCacheKey,
  LOOKUP_CACHE_VERSION,
  normalizeTerm,
  phraseCandidates,
  shardKey,
  tokenizeSentence,
} from './lookup'

/** 必须与 scripts/build_dict.py 的 DICT_VERSION 一致（tests/dict-data.test.ts 会核对） */
export const DICT_VERSION = 'ecdict-1.0.28-r3'

const CONTEXT_CACHE_KEY = 'dtl.sensecache'
const CONTEXT_CACHE_LIMIT = 400
const CONTEXT_CACHE_TTL = 1000 * 60 * 60 * 24 * 30

const shardPromises = new Map<string, Promise<DictShard | null>>()
const loadedShards = new Map<string, DictShard>()
export const GENERAL_DICT_VERSION = 'ecdict-39cfb96'
export const GENERAL_DICT_CACHE_NAME = `general-dict-${GENERAL_DICT_VERSION}`
const generalShards = new Map<string, Promise<DictShard | null>>()

async function lookupGeneralWord(word: string): Promise<DictEntry | undefined> {
  if (!word) return undefined
  const key = word.replace(/[^a-z]/g, '').slice(0, 3).padEnd(3, '_')
  let task = generalShards.get(key)
  if (!task) {
    task = fetch(`/lexicon/${GENERAL_DICT_VERSION}/${key}.json`, {
      signal: AbortSignal.timeout(8000),
    }).then(async response => response.ok ? await response.json() as DictShard : null).catch(() => null)
    generalShards.set(key, task)
    const pending = task
    void task.then(result => {
      if (!result && generalShards.get(key) === pending) generalShards.delete(key)
    })
    if (generalShards.size > 48) generalShards.delete(generalShards.keys().next().value!)
  }
  return (await task)?.entries?.[word]
}

function loadShard(key: string): Promise<DictShard | null> {
  const cached = shardPromises.get(key)
  if (cached) return cached
  const task = fetch(`/dict/${key}.json?v=${DICT_VERSION}`, { signal: AbortSignal.timeout(6000) })
    .then(res => (res.ok ? res.json() as Promise<DictShard> : null))
    .catch(() => null)
  shardPromises.set(key, task)
  // 网络错误、损坏响应或临时 404 不能永久污染本次会话的内存缓存。
  // 成功分片仍复用 Promise，失败后下一次查询会重新请求。
  void task.then(result => {
    if (result === null && shardPromises.get(key) === task) shardPromises.delete(key)
    if (result) loadedShards.set(key, result)
  })
  return task
}

/** 取候选词条对应的本地词典条目；只下载候选涉及的分片 */
export async function loadEntries(terms: string[]): Promise<Map<string, DictEntry>> {
  const keys = [...new Set(terms.map(shardKey))]
  if (keys.some(key => !loadedShards.has(key))) await Promise.all(keys.map(loadShard))
  const merged = new Map<string, DictEntry>()
  for (const term of terms) {
    const entry = loadedShards.get(shardKey(term))?.entries[term]
    if (entry) merged.set(term, entry)
  }
  return merged
}

export interface LocalLookup {
  /** 本地词典能确定的最佳词条：优先最长的已收录词组，否则是被点击的词 */
  term: string
  entry?: DictEntry
  candidates: string[]
}

/**
 * 在用户抬手打开查词面板前先把相关分片放进内存 Promise 缓存。
 * 移动端 pointerdown 通常早于 click，能把网络等待藏到点击动作里。
 */
export function prefetchLookup(sentence: string, wordIndex: number): void {
  const tokens = tokenizeSentence(sentence).map(t => normalizeTerm(t.text))
  void loadEntries(phraseCandidates(tokens, wordIndex))
  const word = tokens[wordIndex]
  if (word) void loadEntries([word]).then(entries => {
    if (!entries.get(word)?.senses.length) void lookupGeneralWord(word)
  })
}

export async function lookupLocal(
  sentence: string,
  wordIndex: number,
  onPartial?: (result: Pick<LocalLookup, 'term' | 'entry'>) => void,
): Promise<LocalLookup> {
  const tokens = tokenizeSentence(sentence).map(t => normalizeTerm(t.text))
  const candidates = phraseCandidates(tokens, wordIndex)
  const word = tokens[wordIndex] ?? ''
  // 候选词组并行加载；单词所在分片先单独取结果，让 UI 先显示可用的基础释义。
  const allEntriesPromise = loadEntries(candidates)
  const wordEntries = await loadEntries(word ? [word] : [])
  let wordEntry = wordEntries.get(word)
  if (wordEntry?.senses.length) onPartial?.({ term: word, entry: wordEntry })
  else {
    wordEntry = await lookupGeneralWord(word) ?? wordEntry
    if (wordEntry) onPartial?.({ term: word, entry: wordEntry })
  }

  const entries = await allEntriesPromise
  const phrase = candidates.find(c => c !== word && entries.get(c)?.senses.length)
  const term = phrase ?? word
  return { term, entry: (phrase ? entries.get(phrase) : wordEntry) ?? entries.get(word), candidates }
}

interface CachedSense extends LookupResult {
  ts: number
}

function readContextCache(): Record<string, CachedSense> {
  try {
    return JSON.parse(localStorage.getItem(CONTEXT_CACHE_KEY) || '{}') as Record<string, CachedSense>
  } catch {
    return {}
  }
}

export function readCachedSense(key: string): LookupResult | null {
  const hit = readContextCache()[key]
  if (!hit || Date.now() - hit.ts > CONTEXT_CACHE_TTL) return null
  return hit
}

function writeCachedSense(key: string, result: LookupResult) {
  try {
    const all = readContextCache()
    all[key] = { ...result, ts: Date.now() }
    const keys = Object.keys(all)
    if (keys.length > CONTEXT_CACHE_LIMIT) {
      keys.sort((a, b) => all[a].ts - all[b].ts)
        .slice(0, keys.length - CONTEXT_CACHE_LIMIT)
        .forEach(k => delete all[k])
    }
    localStorage.setItem(CONTEXT_CACHE_KEY, JSON.stringify(all))
  } catch (error) {
    // 缓存写不进去不影响本次查询结果，只记录不打扰用户
    console.warn('sense cache write failed', error)
  }
}

export function senseCacheKeyOf(req: LookupRequest, profile = loadAiProfile()): string {
  return contextCacheKey(normalizeTerm(req.word), req.wordIndex, req.sentence, LOOKUP_CACHE_VERSION) + '|' + profile
}

export async function lookupContext(req: LookupRequest, signal: AbortSignal): Promise<LookupResult> {
  signal.throwIfAborted()
  const profile = loadAiProfile()
  const cacheKey = senseCacheKeyOf(req, profile)
  const cached = readCachedSense(cacheKey)
  if (cached) return cached
  const res = await fetch('/api/lookup', {
    method: 'POST',
    headers: aiRequestHeaders(profile),
    body: JSON.stringify(req),
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  })
  const data = await res.json() as LookupResult
  if (!res.ok && res.status !== 429) throw new Error(`lookup failed: ${res.status}`)
  if (!data || typeof data.source !== 'string') {
    return {
      term: req.word, lemma: req.word, phonetic: '', partOfSpeech: '',
      contextMeaning: '', explanation: '', otherMeanings: [], source: 'dictionary',
    }
  }
  if (data.source === 'ai' && data.contextMeaning) writeCachedSense(cacheKey, data)
  return data
}
