import { readFileSync } from 'node:fs'
import { BatchParser, buildTranslationPrompt } from '../../app/engine/src/lib/translate.ts'
import type { EngineCue } from '../../app/shared/engine-protocol.ts'

const data = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { cues: EngineCue[]; zh: Record<string, string> }
const target = data.cues.findIndex(c => !data.zh[c.id])
const cues = data.cues.slice(target, target + 1)
const prompt = buildTranslationPrompt({ title: 'Lex Fridman Podcast', cues, before: data.cues.slice(target - 2, target), after: data.cues.slice(target + 1, target + 3), glossary: [] })
console.log(prompt.user)
const res = await fetch('https://api.ant-ling.com/v1/chat/completions', {
  method: 'POST',
  headers: { Authorization: `Bearer ${process.env.LING_API_KEY}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'Ling-3.1-flash', messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }], max_tokens: 400, temperature: 0.1, thinking: { type: 'disabled' } }),
})
const body = await res.json() as { choices: Array<{ message: { content: string } }> }
const text = body.choices[0].message.content
console.log('RAW:', JSON.stringify(text))
const parser = new BatchParser(prompt.localIds, prompt.sources)
console.log('PARSED:', [...parser.push(text), ...parser.finish()])
