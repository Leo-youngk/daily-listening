// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  assessTrack, combineCoverage, cueId, mergeCueLists, normalizeTiming, revisionOf, segmentSentences, subtractIntervals,
} from '../engine/src/lib/captions'
import type { RawCue } from '../engine/src/lib/captions'
import {
  acceptableTranslation, BatchParser, buildTranslationPrompt, checkTranslation, duplicateFlags, glossaryCandidates,
  localTranslation, repeatedSound, selectBatch,
} from '../engine/src/lib/translate'
import { byteForTime, parseMp3Map, planWindows, timeForByte } from '../engine/src/lib/asr'
import { CODESPACE, summarizeItems, ZININ } from '../engine/src/lib/sources/apify'
import { StorageGuard, StorageGuardError } from '../engine/src/lib/guard'
import { sameEpisode } from '../engine/src/lib/sources/publisher'
import { isEngineEpisodeId, podcastEpisodeId, youtubeEpisodeId } from '../shared/engine-protocol'
import type { EngineCue } from '../shared/engine-protocol'

const autoCues: RawCue[] = [
  { start: 0.1, end: 3, text: '>> welcome back to the show. Today we' },
  { start: 2.5, end: 5, text: 'talk about luck. Dr. Smith is here.' },
  { start: 5.2, end: 7, text: '>> Thanks for having me.' },
  { start: 7.1, end: 9, text: '[Music]' },
  { start: 9.5, end: 12, text: 'So, let us begin.' },
]

describe('caption normalization', () => {
  it('splits sentences across cue boundaries, keeps abbreviations and marks speaker turns', () => {
    const cues = segmentSentences(autoCues, 'yt-auto')
    expect(cues.map(c => c.en)).toEqual([
      'welcome back to the show.',
      'Today we talk about luck.',
      'Dr. Smith is here.',
      'Thanks for having me.',
      'So, let us begin.',
    ])
    expect(cues[0].turn).toBe(true)
    expect(cues[3].turn).toBe(true)
    expect(cues[1].start).toBeGreaterThan(cues[0].start)
    expect(cues.every(c => c.end >= c.start)).toBe(true)
  })

  it('clamps rolling overlaps and removes repeated rolling prefixes', () => {
    const rows = normalizeTiming([
      { start: 0, end: 4, text: 'hello there' },
      { start: 2, end: 6, text: 'hello there my friend' },
      { start: 2, end: 6, text: 'hello there my friend' },
    ])
    expect(rows.map(r => r.text)).toEqual(['hello there', 'my friend'])
    expect(rows[0].end).toBeLessThanOrEqual(2)
  })

  it('caps very long spoken sentences at a clause boundary', () => {
    const long = Array.from({ length: 60 }, (_, k) => `word${k}`).join(' ') + ', and then ' +
      Array.from({ length: 30 }, (_, k) => `more${k}`).join(' ') + '.'
    const cues = segmentSentences([{ start: 0, end: 40, text: long }], 'yt-manual')
    expect(cues.length).toBeGreaterThan(1)
    expect(Math.max(...cues.map(c => c.en.length))).toBeLessThanOrEqual(260)
    expect(cues.map(c => c.en).join(' ').split(' ').length).toBe(long.split(' ').length)
  })

  it('stable ids survive unrelated edits; revisions change on any text change', () => {
    const a = segmentSentences(autoCues, 'yt-auto')
    const b = segmentSentences(autoCues.map(c => c.text === 'So, let us begin.' ? { ...c, text: 'So, let us start.' } : c), 'yt-auto')
    expect(a[0].id).toBe(b[0].id)
    expect(a.at(-1)!.id).not.toBe(b.at(-1)!.id)
    expect(revisionOf(a)).not.toBe(revisionOf(b))
    expect(cueId(1.23, 'Hello  world')).toBe(cueId(1.21, 'hello world'))
  })
})

describe('coverage model', () => {
  const dense = (from: number, to: number): RawCue[] =>
    Array.from({ length: Math.floor((to - from) / 3) }, (_, k) => ({ start: from + k * 3, end: from + k * 3 + 3, text: 'one two three four five six seven' }))

  it('a whole track proves internal silence, but a dense track that stops at 20 of 180 minutes is suspect', () => {
    const silentGap = assessTrack({ src: 'yt-manual', provider: 'native', cues: [...dense(0, 600), ...dense(900, 3600)], wholeTrack: true, timed: true }, 3600)
    expect(silentGap.coverage.missing).toEqual([])
    const cut = assessTrack({ src: 'yt-manual', provider: 'panel', cues: dense(0, 1200), wholeTrack: true, timed: true }, 10_800)
    expect(cut.suspectTruncated).toBe(true)
    expect(cut.coverage.missing).toEqual([{ start: 1200, end: 10_800 }])
    expect(cut.coverage.ratio).toBeLessThan(0.2)
  })

  it('partial sources only vouch for what they contain; ASR windows fill exactly the gap', () => {
    const partial = assessTrack({ src: 'yt-manual', provider: 'dom', cues: [...dense(0, 1200), ...dense(1500, 4500), ...dense(5400, 10_800)], wholeTrack: false, timed: true }, 10_800)
    expect(partial.coverage.missing).toEqual([{ start: 1200, end: 1500 }, { start: 4500, end: 5400 }])
    const windows = planWindows(partial.coverage.missing, 5000)
    // The window containing the playhead goes first.
    expect(windows[0]).toEqual({ start: 4950, end: 5100 })
    const asr = windows.map(w => assessTrack({ src: 'asr', provider: 'whisper', cues: dense(w.start, w.end), wholeTrack: false, timed: true, range: w }, 10_800).coverage)
    expect(combineCoverage([partial.coverage, ...asr], 10_800).missing).toEqual([])
  })

  it('untimed text never produces a timeline', () => {
    const result = assessTrack({ src: 'publisher', provider: 'rss', cues: [{ start: 0, end: 0, text: 'Plain text.' }], wholeTrack: true, timed: false }, 600)
    expect(result.coverage.ratio).toBe(0)
  })

  it('merging ASR keeps existing cues and drops overlap duplicates', () => {
    const existing: EngineCue[] = segmentSentences([{ start: 0, end: 5, text: 'We start here today.' }], 'yt-manual')
    const asr = segmentSentences([{ start: 0.2, end: 5, text: 'We start here today.' }, { start: 6, end: 9, text: 'And continue after.' }], 'asr')
    const merged = mergeCueLists(existing, asr)
    expect(merged.map(c => c.en)).toEqual(['We start here today.', 'And continue after.'])
    expect(subtractIntervals({ start: 0, end: 10 }, [{ start: 0, end: 4 }, { start: 6, end: 10 }])).toEqual([{ start: 4, end: 6 }])
  })
})

describe('translation planning and validation', () => {
  const cues: EngineCue[] = Array.from({ length: 200 }, (_, k) => ({ id: `c${k}`, start: k * 5, end: k * 5 + 4, en: `Sentence number ${k} is right here for you.`, src: 'yt-manual' }))

  it('P0 starts at the playhead; background batches respect the character budget', () => {
    const done = new Set<string>()
    const p0 = selectBatch({ cues, eligible: id => !done.has(id), playhead: 500 })!
    expect(p0.priority).toBe(0)
    expect(p0.cueIds[0]).toBe('c100')
    for (const id of cues.slice(100, 170).map(c => c.id)) done.add(id)
    const bg = selectBatch({ cues, eligible: id => !done.has(id), playhead: 500, backgroundChars: 900 })!
    expect(bg.priority).toBe(3)
    expect(bg.chars).toBeLessThanOrEqual(900 * 1.15)
    expect(bg.cueIds[0]).toBe('c170')
  })

  it('maps local ids back to cue ids, ignores unknown/duplicate rows and tolerates glued objects', () => {
    const prompt = buildTranslationPrompt({ title: 'T', cues: cues.slice(0, 3), before: [], after: [], glossary: [] })
    const parser = new BatchParser(prompt.localIds, prompt.sources)
    const out = [
      ...parser.push('{"i":1,"zh":"第一句。"}{"i":2,'),
      ...parser.push('"zh":"第二句。"}\n{"i":2,"zh":"重复"}\n{"i":9,"zh":"未知"}\n{"i":3,"zh":"third"}'),
      ...parser.finish(),
    ]
    expect(out).toEqual([{ id: 'c0', zh: '第一句。' }, { id: 'c1', zh: '第二句。' }])
    expect(JSON.parse(prompt.user).target[0]).toEqual({ i: 1, en: cues[0].en })
  })

  it('accepts digits and short proper nouns but not untranslated sentences', () => {
    expect(acceptableTranslation('34.', '34。')).toBe(true)
    expect(acceptableTranslation('Capital One.', 'Capital One')).toBe(true)
    expect(acceptableTranslation('This is a full English sentence.', 'This is a full English sentence.')).toBe(false)
    expect(localTranslation('Yeah.')).toBe('对。')
  })

  it('flags omissions, untranslated output, numbers, glossary drift and shifted duplicates', () => {
    expect(checkTranslation('The meeting has twelve hundred people in a very large room today.', '会。', [])).toBe('short')
    expect(checkTranslation('We invested 1,200 dollars in the first round of the company.', '我们在第一轮投入了一些钱。', [])).toBe('numbers')
    expect(checkTranslation('Sam Altman said it.', '萨姆说的。', [{ en: 'Sam Altman', zh: '萨姆·奥尔特曼' }])).toBe('glossary')
    expect(checkTranslation('That is the problem with it.', '这就是问题所在。', [])).toBe('ok')
    expect(duplicateFlags([{ en: 'A long line one', zh: '这是一模一样的长译文' }, { en: 'Another line', zh: '这是一模一样的长译文' }])).toEqual([false, true])
  })

  it('collects repeated proper nouns for the shared glossary', () => {
    const text: EngineCue[] = ['I spoke with Sam Altman.', 'Then Sam Altman said OpenAI would wait.', 'OpenAI agreed.', 'We asked OpenAI again.']
      .map((en, k) => ({ id: `g${k}`, start: k, end: k + 1, en, src: 'yt-manual' }))
    const terms = glossaryCandidates(text, 'Sam Altman: The Future | Lex Fridman Podcast')
    expect(terms).toContain('Sam Altman')
    expect(terms).toContain('OpenAI')
  })
})

describe('MP3 time map for gap-only ASR', () => {
  // ID3v2 (10 bytes, size 0) + MPEG-1 Layer III 128 kbps 44.1 kHz frames.
  const frame = (n: number) => {
    const size = 417
    const out = new Uint8Array(10 + size * n)
    out.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0])
    for (let k = 0; k < n; k++) out.set([0xff, 0xfb, 0x90, 0x00], 10 + k * size)
    return out
  }
  it('maps time to bytes for CBR and back', () => {
    const map = parseMp3Map(frame(40), 10 + 128_000 / 8 * 600)!
    expect(map.kind).toBe('cbr')
    expect(map.bitrate).toBe(128_000)
    expect(Math.round(map.durationSec)).toBe(600)
    expect(byteForTime(map, 300)).toBe(10 + 300 * 16_000)
    expect(Math.round(timeForByte(map, byteForTime(map, 123)))).toBe(123)
  })
})

describe('Apify adapters', () => {
  it('normalize successful, missing-caption and unavailable rows without trusting SUCCEEDED', () => {
    const ok = summarizeItems(ZININ, [{ videoId: 'abcdefghijk', isAutoGenerated: true, language: 'en', durationSeconds: 60, segments: [{ start: 0, duration: 2, text: 'hi there' }] }], 'abcdefghijk')
    expect(ok.kind).toBe('track')
    expect(summarizeItems(ZININ, [{ videoId: 'abcdefghijk', status: 'NO_CAPTIONS', error: 'This video has no captions.' }], 'abcdefghijk').kind).toBe('no_captions')
    expect(summarizeItems(CODESPACE, [{ videoId: 'abcdefghijk', status: 'video_unavailable' }], 'abcdefghijk').kind).toBe('unavailable')
    expect(summarizeItems(ZININ, [], 'abcdefghijk')).toEqual({ kind: 'failed', reason: 'empty_dataset' })
    expect(summarizeItems(CODESPACE, [{ videoId: 'abcdefghijk', status: 'ok', transcriptLanguageCode: 'de', segments: [{ start: 0, duration: 1, text: 'hallo' }] }], 'abcdefghijk').kind).toBe('no_captions')
    expect(ZININ.input('abcdefghijk', 'n1')).toMatchObject({ dlRequest: 'n1', anyLanguageFallback: false })
    expect(CODESPACE.input('abcdefghijk', 'n1')).toMatchObject({ aiFallback: false })
  })
})

describe('publisher identity checks and ids', () => {
  it('rejects a transcript of a different episode', () => {
    const words = (seed: string) => Array.from({ length: 40 }, (_, k) => `${seed}${k}word`).join(' ')
    const ref: RawCue[] = [0, 1700, 3400].map(t => ({ start: t + 10, end: t + 20, text: words('alpha') }))
    const other: RawCue[] = [0, 1700, 3400].map(t => ({ start: t + 10, end: t + 20, text: words('beta') }))
    expect(sameEpisode(ref, ref, 3600)).toBe(true)
    expect(sameEpisode(other, ref, 3600)).toBe(false)
  })
  it('episode ids are stable and validated', () => {
    expect(youtubeEpisodeId('abcdefghijk')).toBe('yt_abcdefghijk')
    expect(podcastEpisodeId(' https://a.example/x.mp3 ')).toBe(podcastEpisodeId('https://a.example/x.mp3'))
    expect(isEngineEpisodeId(podcastEpisodeId('https://a.example/x.mp3'))).toBe(true)
    expect(isEngineEpisodeId('yt_../etc')).toBe(false)
  })
})

describe('storage guard', () => {
  it('trips on a spin, refuses storage while held, and holds four times longer each time', () => {
    let now = 1_000_000
    const guard = new StorageGuard({ limitPerMinute: 100, holdMs: 10_000, maxHoldMs: 100_000, now: () => now })
    for (let k = 0; k < 100; k++) expect(guard.check()).toBe(false)
    expect(guard.check()).toBe(true)
    expect(guard.tripped).toBe(true)
    expect(() => guard.check()).toThrow(StorageGuardError)
    now += 10_001
    expect(guard.tripped).toBe(false)
    for (let k = 0; k < 100; k++) guard.check()
    expect(guard.check()).toBe(true)
    expect(guard.trippedUntil - now).toBe(40_000)
    now += 40_001
    for (let k = 0; k < 101; k++) guard.check()
    expect(guard.trippedUntil - now).toBe(100_000)
  })

  it('never trips on a steady real workload', () => {
    let now = 0
    const guard = new StorageGuard({ limitPerMinute: 100, holdMs: 10_000, maxHoldMs: 100_000, now: () => now })
    for (let k = 0; k < 10_000; k++) {
      now += 700 // ~86 calls per minute
      expect(guard.check()).toBe(false)
    }
    expect(guard.trips).toBe(0)
  })
})

describe('lines with nothing to translate', () => {
  it('recognizes repeated sound effects but not ordinary sentences', () => {
    expect(repeatedSound('Doom Doom Doom Doom Doom Doom Boom Boom Boom Boom Boom Boom')).toBe(true)
    expect(repeatedSound('La la la la.')).toBe(true)
    expect(repeatedSound('No, no, no.')).toBe(false)
    expect(repeatedSound('I think that they all sort of coexist.')).toBe(false)
    expect(repeatedSound('Yeah, yeah, I know, I know.')).toBe(false)
  })
})
