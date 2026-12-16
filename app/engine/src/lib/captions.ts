/**
 * Caption normalization and coverage model.
 *
 * Raw tracks from any source (YouTube timedtext, Apify actors, publisher pages,
 * RSS transcripts, ASR segments) become one list of sentence cues with stable
 * IDs. Coverage is an interval model over the media duration, not "the last cue
 * time": a complete timed track proves its own silences, a partial source does not.
 */
import type { CoverageInterval, CueSource, EngineCoverage, EngineCue } from '../../../shared/engine-protocol.ts'
import { fnvHash } from '../../../shared/engine-protocol.ts'

export interface RawCue {
  start: number
  end: number
  text: string
}

export interface SourceTrack {
  src: CueSource
  /** Which adapter produced it (native, apify:zinin, lexfridman, rss, whisper). */
  provider: string
  cues: RawCue[]
  /**
   * The source returned a whole track/file, so gaps inside it are silence.
   * A DOM snapshot or an ASR window must leave this false.
   */
  wholeTrack: boolean
  /** False for plain-text transcripts: never invent a timeline for them. */
  timed: boolean
  /** Explicit range the source vouches for, e.g. an ASR segment window. */
  range?: CoverageInterval
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

export function cleanCaptionText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (match, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      }
      return ENTITY[name.toLowerCase()] ?? match
    })
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "[Music]", "(Applause)", "♪♪" — evidence the track covers the time, not speech. */
export function isNonSpeech(text: string): boolean {
  const t = text.trim()
  return !t || /^[[(（【][^\])）】]{0,40}[\])）】]$/.test(t) || /^[♪♫\s]+$/.test(t)
}

const ABBREVIATIONS = new Set([
  'mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'st.', 'sr.', 'jr.', 'vs.', 'etc.', 'e.g.', 'i.e.', 'u.s.', 'u.k.', 'no.',
  'vol.', 'fig.', 'inc.', 'ltd.', 'co.', 'corp.', 'gen.', 'gov.', 'sen.', 'rep.', 'mt.', 'ft.', 'approx.', 'a.m.', 'p.m.',
])

interface Token {
  text: string
  start: number
  end: number
  /** First token of a speaker turn. */
  turn: boolean
}

function tokenize(cues: RawCue[]): Token[] {
  const tokens: Token[] = []
  for (let k = 0; k < cues.length; k++) {
    const cue = cues[k]
    let text = cue.text
    let turn = false
    // Auto captions mark turns with ">>", publisher-edited tracks with a leading dash.
    if (/^(?:>>|&gt;&gt;)\s*/.test(text)) {
      text = text.replace(/^(?:>>|&gt;&gt;)\s*/, '')
      turn = true
    } else if (/^-\s+\S/.test(text)) {
      text = text.replace(/^-\s+/, '')
      turn = true
    }
    const words = text.split(' ').filter(Boolean)
    if (!words.length) continue
    // Interpolate word times by character offset inside the cue.
    const total = words.reduce((n, w) => n + w.length + 1, 0)
    const span = Math.max(0.05, cue.end - cue.start)
    let offset = 0
    for (let w = 0; w < words.length; w++) {
      const begin = cue.start + span * (offset / total)
      offset += words[w].length + 1
      const finish = cue.start + span * (offset / total)
      // A mid-cue ">>" also starts a turn.
      if (words[w] === '>>') {
        if (w + 1 < words.length) turn = true
        continue
      }
      tokens.push({ text: words[w], start: begin, end: finish, turn })
      turn = false
    }
  }
  return tokens
}

function endsSentence(word: string, next: Token | undefined): boolean {
  if (!/[.?!…]["'”’)\]]*$/.test(word)) return false
  const lower = word.toLowerCase().replace(/["'”’)\]]+$/, '')
  if (ABBREVIATIONS.has(lower)) return false
  if (/^[A-Z]\.$/.test(word)) return false // initials: "J. R. R."
  if (!next) return true
  // Lowercase continuation after "." is usually a decimal, URL or a caption glitch.
  return /^["'“‘(\[]?[A-Z0-9¿¡]/.test(next.text) || next.turn
}

const CLAUSE_BREAK = /[,;:—–]$|^-$/
const CONJUNCTION = /^(?:and|but|so|because|which|who|where|when|while|although|though|or|then|if)$/i

export interface SegmentOptions {
  /** Soft target to start looking for a clause break. */
  softChars?: number
  /** Hard cap for one sentence cue. */
  maxChars?: number
  maxSeconds?: number
  pauseSeconds?: number
}

/**
 * Turn timed raw cues into sentence cues. Works for punctuated tracks
 * (manual and 2025+ auto captions) and falls back to pauses/length for
 * unpunctuated ones.
 */
export function segmentSentences(cues: RawCue[], src: CueSource, options: SegmentOptions = {}): EngineCue[] {
  const softChars = options.softChars ?? 160
  const maxChars = options.maxChars ?? 240
  const maxSeconds = options.maxSeconds ?? 18
  const pauseSeconds = options.pauseSeconds ?? 2.2
  const speech = normalizeTiming(cues.filter(c => !isNonSpeech(c.text)))
  const punctuated = speech.length > 0 && countPunctuation(speech) / Math.max(1, totalChars(speech)) > 1 / 400
  const tokens = tokenize(speech)
  const out: EngineCue[] = []
  let current: Token[] = []
  let chars = 0

  const flush = (upto = current.length) => {
    if (!upto) return
    const part = current.slice(0, upto)
    current = current.slice(upto)
    chars = current.reduce((n, t) => n + t.text.length + 1, 0)
    const en = part.map(t => t.text).join(' ').trim()
    if (!en) return
    out.push({
      id: '',
      start: round2(part[0].start),
      end: round2(Math.max(part[part.length - 1].end, part[0].start + 0.3)),
      en,
      ...(part[0].turn ? { turn: true } : {}),
      src,
    })
  }

  const bestClauseBreak = (): number => {
    // Prefer a punctuation clause break after a reasonable prefix, else a conjunction.
    let fallback = -1
    let running = 0
    for (let k = 0; k < current.length - 1; k++) {
      running += current[k].text.length + 1
      if (running < 60) continue
      if (CLAUSE_BREAK.test(current[k].text)) fallback = k + 1
      else if (fallback < 0 && CONJUNCTION.test(current[k + 1].text)) fallback = k + 1
    }
    return fallback
  }

  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k]
    const previous = current[current.length - 1]
    if (previous && (token.turn || token.start - previous.end > pauseSeconds)) flush()
    current.push(token)
    chars += token.text.length + 1
    const next = tokens[k + 1]
    if (punctuated ? endsSentence(token.text, next) : (next && next.start - token.end > 0.9 && chars > 40)) {
      flush()
      continue
    }
    const spanSec = token.end - current[0].start
    if (chars > maxChars || spanSec > maxSeconds || (!punctuated && chars > softChars)) {
      const cut = bestClauseBreak()
      flush(cut > 0 ? cut : current.length)
    } else if (chars > softChars && CLAUSE_BREAK.test(token.text) && next && !endsSentence(next.text, tokens[k + 2])) {
      // Long spoken sentences are split at a clause boundary rather than at 240 chars mid-phrase.
      const remaining = lookaheadToSentenceEnd(tokens, k + 1, maxChars)
      if (remaining > 70) flush()
    }
  }
  flush()
  return assignIds(mergeFragments(out))
}

function lookaheadToSentenceEnd(tokens: Token[], from: number, limit: number): number {
  let chars = 0
  for (let k = from; k < tokens.length && chars < limit; k++) {
    chars += tokens[k].text.length + 1
    if (endsSentence(tokens[k].text, tokens[k + 1]) || tokens[k + 1]?.turn) return chars
  }
  return chars
}

/** Glue 1–2 word fragments without terminal punctuation onto the previous cue of the same turn. */
function mergeFragments(cues: EngineCue[]): EngineCue[] {
  const out: EngineCue[] = []
  for (const cue of cues) {
    const prev = out[out.length - 1]
    const words = cue.en.split(' ').length
    if (prev && !cue.turn && words <= 2 && !/[.?!…]["'”’)]*$/.test(cue.en) && cue.start - prev.end < 1.2
      && prev.en.length + cue.en.length < 280) {
      prev.en = `${prev.en} ${cue.en}`
      prev.end = Math.max(prev.end, cue.end)
      continue
    }
    out.push({ ...cue })
  }
  return out
}

export function cueId(start: number, en: string): string {
  return `c${fnvHash(`${Math.round(start * 10)}|${en.replace(/\s+/g, ' ').trim().toLowerCase()}`)}`
}

function assignIds(cues: EngineCue[]): EngineCue[] {
  const seen = new Map<string, number>()
  return cues.map(cue => {
    let id = cueId(cue.start, cue.en)
    const n = seen.get(id) ?? 0
    seen.set(id, n + 1)
    if (n) id = `${id}_${n}`
    return { ...cue, id }
  })
}

/** Sort, drop invalid/duplicate rolling lines, clamp overlapping display windows. */
export function normalizeTiming(cues: RawCue[]): RawCue[] {
  const sorted = cues
    .map(c => ({ start: Number(c.start), end: Number(c.end), text: cleanCaptionText(String(c.text ?? '')) }))
    .filter(c => Number.isFinite(c.start) && c.start >= 0 && c.text)
    .map(c => ({ ...c, end: Number.isFinite(c.end) && c.end > c.start ? c.end : c.start + 2 }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const out: RawCue[] = []
  let prevOriginal = ''
  for (const cue of sorted) {
    const prev = out[out.length - 1]
    const original = cue.text
    if (prev) {
      // Exact repeats (scrolling captions / overlapping merged sources).
      if ((original === prev.text || original === prevOriginal) && cue.start - prev.start < 6) {
        prev.end = Math.max(prev.end, cue.end)
        continue
      }
      // Rolling captions repeat the previous line as a prefix: keep only the new words.
      const base = original.startsWith(prevOriginal + ' ') ? prevOriginal : original.startsWith(prev.text + ' ') ? prev.text : ''
      if (base && cue.start - prev.start < 8) cue.text = original.slice(base.length + 1)
      if (prev.end > cue.start) prev.end = Math.max(prev.start + 0.2, cue.start)
    }
    prevOriginal = original
    out.push(cue)
  }
  return out
}

function countPunctuation(cues: RawCue[]): number {
  let n = 0
  for (const c of cues) n += (c.text.match(/[.?!]/g) ?? []).length
  return n
}

function totalChars(cues: RawCue[]): number {
  return cues.reduce((n, c) => n + c.text.length, 0)
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/* ------------------------------------------------------------------ coverage */

export function mergeIntervals(intervals: CoverageInterval[], joinGap = 0): CoverageInterval[] {
  const sorted = intervals.filter(r => r.end > r.start).sort((a, b) => a.start - b.start)
  const out: CoverageInterval[] = []
  for (const r of sorted) {
    const prev = out[out.length - 1]
    if (prev && r.start <= prev.end + joinGap) prev.end = Math.max(prev.end, r.end)
    else out.push({ ...r })
  }
  return out
}

export function subtractIntervals(whole: CoverageInterval, covered: CoverageInterval[], minGap = 1): CoverageInterval[] {
  const out: CoverageInterval[] = []
  let cursor = whole.start
  for (const r of mergeIntervals(covered)) {
    if (r.end <= cursor) continue
    if (r.start >= whole.end) break
    if (r.start - cursor >= minGap) out.push({ start: round2(cursor), end: round2(Math.min(r.start, whole.end)) })
    cursor = Math.max(cursor, r.end)
  }
  if (whole.end - cursor >= minGap) out.push({ start: round2(cursor), end: round2(whole.end) })
  return out
}

export interface TrackAssessment {
  coverage: EngineCoverage
  /** Speech stops suspiciously early while it was dense right before the cut. */
  suspectTruncated: boolean
  speechWords: number
}

/**
 * Coverage for a single source track. A whole timed track covers [0, duration]
 * unless it shows truncation: dense speech up to the last cue, then nothing for
 * the remaining > max(10 min, 12%) of the media.
 */
export function assessTrack(track: SourceTrack, durationSec: number | null): TrackAssessment {
  const duration = durationSec && durationSec > 0 ? durationSec : null
  const speech = track.cues.filter(c => !isNonSpeech(c.text))
  const words = speech.reduce((n, c) => n + c.text.split(/\s+/).filter(Boolean).length, 0)
  if (!track.timed) {
    return { coverage: { durationSec: duration, covered: [], missing: duration ? [{ start: 0, end: duration }] : [], ratio: 0 }, suspectTruncated: false, speechWords: words }
  }
  const all = track.cues.filter(c => Number.isFinite(c.start) && Number.isFinite(c.end))
  const lastEnd = all.reduce((m, c) => Math.max(m, c.end), 0)
  const firstStart = all.reduce((m, c) => Math.min(m, c.start), Infinity)
  const limit = duration ?? lastEnd
  let covered: CoverageInterval[]
  let suspectTruncated = false
  if (track.range) {
    covered = [{ start: track.range.start, end: Math.min(limit, track.range.end) }]
  } else if (track.wholeTrack) {
    const tail = limit - lastEnd
    const window = speech.filter(c => c.start >= lastEnd - 300)
    const tailWords = window.reduce((n, c) => n + c.text.split(/\s+/).length, 0)
    const denseAtCut = tailWords / Math.max(60, Math.min(300, lastEnd)) * 60 > 60
    suspectTruncated = Boolean(duration && tail > Math.max(600, duration * 0.12) && denseAtCut)
    covered = suspectTruncated ? [{ start: 0, end: lastEnd }] : [{ start: 0, end: limit }]
  } else {
    // Partial sources only vouch for the time between cues they actually contain.
    covered = mergeIntervals(speech.map(c => ({ start: c.start, end: Math.max(c.end, c.start + 1) })), 20)
    if (covered.length && Number.isFinite(firstStart) && firstStart <= 30) covered[0].start = 0
  }
  covered = mergeIntervals(covered.map(r => ({ start: Math.max(0, r.start), end: Math.min(limit, r.end) })))
  const missing = duration ? subtractIntervals({ start: 0, end: duration }, covered, 2) : []
  const coveredSec = covered.reduce((n, r) => n + (r.end - r.start), 0)
  return {
    coverage: {
      durationSec: duration,
      covered: covered.map(r => ({ start: round2(r.start), end: round2(r.end) })),
      missing,
      ratio: duration ? Math.min(1, round2(coveredSec / duration)) : (covered.length ? 1 : 0),
    },
    suspectTruncated,
    speechWords: words,
  }
}

/** Combine coverage from several accepted tracks (e.g. a partial track plus ASR windows). */
export function combineCoverage(parts: EngineCoverage[], durationSec: number | null): EngineCoverage {
  const duration = durationSec && durationSec > 0 ? durationSec : null
  const covered = mergeIntervals(parts.flatMap(p => p.covered), 1)
  const missing = duration ? subtractIntervals({ start: 0, end: duration }, covered, 2) : []
  const coveredSec = covered.reduce((n, r) => n + (r.end - r.start), 0)
  return {
    durationSec: duration,
    covered,
    missing,
    ratio: duration ? Math.min(1, round2(coveredSec / duration)) : (covered.length ? 1 : 0),
  }
}

/**
 * Merge new cues (e.g. ASR for a gap) into an existing cue list. Existing cues
 * win inside their time; new cues fill only where nothing exists, and a new cue
 * that repeats the neighbouring text (overlap windows) is dropped.
 */
export function mergeCueLists(existing: EngineCue[], incoming: EngineCue[]): EngineCue[] {
  const taken = mergeIntervals(existing.map(c => ({ start: c.start, end: c.end })), 0.3)
  const isTaken = (cue: EngineCue) => {
    const mid = (cue.start + cue.end) / 2
    return taken.some(r => mid >= r.start - 0.1 && mid <= r.end + 0.1)
  }
  const near = (cue: EngineCue) => existing.filter(c => Math.abs(c.start - cue.start) < 25)
  const fresh = incoming.filter(cue => !isTaken(cue) && !near(cue).some(c => textOverlap(c.en, cue.en) > 0.6))
  const merged = [...existing, ...fresh].sort((a, b) => a.start - b.start)
  return assignIds(merged.map(c => ({ ...c, id: '' })))
}

function textOverlap(a: string, b: string): number {
  const grams = (s: string) => {
    const w = s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean)
    const set = new Set<string>()
    for (let i = 0; i + 2 < w.length; i++) set.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`)
    if (!set.size && w.length) set.add(w.join(' '))
    return set
  }
  const x = grams(a)
  const y = grams(b)
  if (!x.size || !y.size) return 0
  let hit = 0
  for (const g of y) if (x.has(g)) hit++
  return hit / Math.min(x.size, y.size)
}

/** Revision id for a cue list: any text or timing edit changes it. */
export function revisionOf(cues: EngineCue[]): string {
  return `r${cues.length.toString(36)}_${fnvHash(cues.map(c => c.id).join(','))}`
}

/** Plain text without timestamps becomes an untimed reading transcript (start=end=0). */
export function untimedCues(paragraphs: string[], src: CueSource): EngineCue[] {
  const sentences: string[] = []
  for (const p of paragraphs) {
    for (const s of cleanCaptionText(p).split(/(?<=[.?!])\s+(?=[A-Z"“])/)) if (s.trim()) sentences.push(s.trim())
  }
  return assignIds(sentences.slice(0, 6000).map(en => ({ id: '', start: 0, end: 0, en, src })))
}
