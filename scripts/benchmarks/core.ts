/** npm run benchmark: verify equality before timing; no network, models or downloaded data. */
import { performance } from 'node:perf_hooks'
import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { alignCaptionTranslations } from '../../app/functions/_lib/caption-alignment.ts'
import type { CaptionCue } from '../../app/functions/_lib/caption-alignment.ts'
import { loadEntries } from '../../app/src/lib/dict.ts'

function oldAlign(en: CaptionCue[], zh: CaptionCue[]) {
  return en.map((s, i) => ({ i, start: Number(s.start.toFixed(2)), end: Number(s.end.toFixed(2)), en: s.text,
    zh: zh.filter(z => z.start < s.end - 0.1 && z.end > s.start + 0.1).map(z => z.text).join('').replace(/\s+/g, ' ').trim() }))
}
async function median(run: () => unknown, repetitions = 5) {
  const times: number[] = []
  for (let n = 0; n < repetitions; n++) { const start = performance.now(); await run(); times.push(performance.now() - start) }
  return times.sort((a, b) => a - b)[Math.floor(times.length / 2)]
}
const results: unknown[] = []
for (const count of [569, 10000, 30000]) {
  const en = Array.from({ length: count }, (_, i) => ({ start: i * 2, end: i * 2 + 1.9, text: `Sentence ${i}.` }))
  const zh = en.map(s => ({ ...s, text: '字幕' }))
  assert.deepEqual(alignCaptionTranslations(en, zh), oldAlign(en, zh))
  for (let n = 0; n < 3; n++) { alignCaptionTranslations(en, zh); oldAlign(en, zh) }
  const before = await median(() => oldAlign(en, zh)), after = await median(() => alignCaptionTranslations(en, zh))
  results.push({ path: 'caption-alignment', rows: count, beforeMs: before, afterMs: after, speedup: before / after })
}
const { entries } = JSON.parse(await readFile(new URL('../../public/dict/co.json', import.meta.url), 'utf8'))
const term = Object.keys(entries)[0]
const oldFetch = globalThis.fetch
try {
  globalThis.fetch = async () => Response.json({ entries })
  const selected = await loadEntries([term])
  assert.deepEqual(selected.get(term), entries[term])
  for (let n = 0; n < 1000; n++) { new Map(Object.entries(entries)); await loadEntries([term]) }
  let oldResult: unknown, newResult: unknown
  const before = await median(() => { for (let n = 0; n < 1000; n++) oldResult = new Map(Object.entries(entries)).get(term) })
  const after = await median(async () => { for (let n = 0; n < 1000; n++) newResult = (await loadEntries([term])).get(term) })
  assert.deepEqual(oldResult, newResult)
  results.push({ path: 'warm-dictionary-selection', fixture: 'public/dict/co.json', shardEntries: Object.keys(entries).length, clicks: 1000, beforeMs: before, afterMs: after, speedup: before / after })
} finally { globalThis.fetch = oldFetch }
console.log(JSON.stringify({ node: process.version, platform: process.platform, repetitions: 5, results }, null, 2))
