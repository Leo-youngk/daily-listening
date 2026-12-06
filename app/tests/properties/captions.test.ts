// @vitest-environment node
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { alignCaptionTranslations } from '../../functions/_lib/caption-alignment'
import type { CaptionCue } from '../../functions/_lib/caption-alignment'
import { extractYoutubeVideoId, parseYoutubeTranscriptDom } from '../../functions/_lib/youtube'
import { parsePodcastTranslationInput } from '../../functions/_lib/podcast-translation'
import { sentenceAt, wordAt } from '../../src/lib/timeline'

const second = fc.integer({ min: -100, max: 10000 }).map(n => n / 10)
const cue = fc.record({ start: second, end: second, text: fc.string({ maxLength: 30 }) })
function reference(en: CaptionCue[], zh: CaptionCue[]) {
  return en.map((s, i) => ({ i, start: Number(s.start.toFixed(2)), end: Number(s.end.toFixed(2)), en: s.text,
    zh: zh.filter(z => z.start < s.end - 0.1 && z.end > s.start + 0.1).map(z => z.text).join('').replace(/\s+/g, ' ').trim() }))
}

it('P01 interval index equals the old algorithm including nested, reversed and unordered cues', () => {
  fc.assert(fc.property(fc.array(cue, { maxLength: 100 }), fc.array(cue, { maxLength: 100 }), (en, zh) => {
    expect(alignCaptionTranslations(en, zh)).toEqual(reference(en, zh))
  }), { numRuns: 2000 })
})

it('P02 all supported sharing forms preserve every 11-character video ID and reject lookalike hosts', () => {
  const id = fc.array(fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'), { minLength: 11, maxLength: 11 }).map(a => a.join(''))
  fc.assert(fc.property(id, fc.constantFrom('youtu.be/', 'youtube.com/watch?v=', 'm.youtube.com/shorts/', 'youtube.com/embed/', 'music.youtube.com/watch?v='), (value, prefix) => {
    expect(extractYoutubeVideoId('https://' + prefix + value + (prefix.endsWith('=') ? '&si=test' : '?si=test'))).toBe(value)
    expect(extractYoutubeVideoId('https://youtube.com.evil.example/watch?v=' + value)).toBeNull()
    expect(extractYoutubeVideoId(value)).toBe(value)
  }))
})

it('P03 native transcript parsing retains the end of long videos and excludes accessibility labels', () => {
  fc.assert(fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 20000 }), { minLength: 1, maxLength: 100 }), seconds => {
    seconds.sort((a, b) => a - b)
    const dom = seconds.map((s, i) => `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}\n${s} seconds\nSentence ${i}.`).join('\n')
    const result = parseYoutubeTranscriptDom('Search transcript\n' + dom + '\nEnglish (auto-generated)\nSubscribe', seconds.at(-1)! + 10)
    expect(result.map(s => s.en)).toEqual(seconds.map((_, i) => `Sentence ${i}.`))
    expect(result.map(s => s.start)).toEqual(seconds)
    expect(result.every((s, i) => s.i === i && s.end > s.start)).toBe(true)
  }))
})

it('P04 translation input keeps timestamps and nonconsecutive IDs; duplicate IDs are rejected', () => {
  fc.assert(fc.property(fc.uniqueArray(fc.nat({ max: 50000 }), { minLength: 1, maxLength: 100 }), ids => {
    const sentences = ids.map((i, n) => ({ i, start: n, end: n + 0.5, en: ` Row ${i}. ` }))
    const result = parsePodcastTranslationInput({ sentences })
    expect(result.sentences).toEqual(sentences.map(s => ({ ...s, en: s.en.trim() })))
    expect(() => parsePodcastTranslationInput({ sentences: [...sentences, sentences[0]] })).toThrow()
  }))
})

it('P05 binary sentence lookup equals a linear specification on sorted finite timelines', () => {
  fc.assert(fc.property(fc.array(fc.nat({ max: 1000 }), { maxLength: 80 }), second, (starts, time) => {
    const sentences = starts.sort((a, b) => a - b).map((start, i) => ({ i, start, end: start + 2, en: '', zh: '' }))
    let expected = -1
    if (sentences.length) {
      expected = Math.max(0, sentences.findLastIndex(s => s.start <= time))
      const previous = sentences[expected - 1]
      if (previous && previous.end > time && previous.end - sentences[expected].start > 0.3) expected--
    }
    expect(sentenceAt(sentences, time)).toBe(expected)
    const words = sentences.flatMap(s => [s.start, s.end])
    expect(wordAt(words, time)).toBe(sentences.findLastIndex(s => s.start <= time))
  }), { numRuns: 1000 })
})

it('P06 unrestricted binary lookup has a reproducible counterexample: ordering is a required precondition', () => {
  const result = fc.check(fc.property(fc.integer({ min: 1, max: 1000 }), n => {
    return wordAt([n, n + 1, 0, 1], 0) === 1
  }))
  expect(result.failed).toBe(true)
  expect(result.counterexample).toEqual([1])
})
