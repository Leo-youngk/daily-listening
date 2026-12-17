/**
 * Creator-published transcripts (timed or reading-only) through one adapter
 * contract: discover → fetch (SSRF-guarded, size-capped) → verify identity →
 * normalize. A transcript that cannot be tied to this exact episode is dropped.
 */
import { fetchPublicHttpUrl } from '../../../../functions/_lib/cf-ai.ts'
import { parsePublisherTranscript, transcriptUrlFromDescription } from '../../../../functions/_lib/publisher-transcript.ts'
import { parseOfficialTranscript } from '../../../../functions/_lib/transcript-parser.ts'
import type { RawCue, SourceTrack } from '../captions.ts'

const MAX_BYTES = 4_000_000

export interface PublisherCandidate {
  adapter: 'lexfridman' | 'description-file' | 'rss'
  url: string
}

export interface PublisherResult {
  adapter: PublisherCandidate['adapter']
  url: string
  track: SourceTrack
  /** Text-only transcripts are reading material, never a fake timeline. */
  timed: boolean
}

async function readLimited(response: Response): Promise<string | null> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body.cancel().catch(() => {})
    return null
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.length
    if (bytes > MAX_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** Candidate transcript links in a YouTube description (never arbitrary pages). */
export function discoverFromDescription(description: string): PublisherCandidate[] {
  const out: PublisherCandidate[] = []
  const lex = transcriptUrlFromDescription(description)
  if (lex) out.push({ adapter: 'lexfridman', url: lex })
  for (const match of description.matchAll(/https:\/\/[^\s"'<>]+?\.(?:vtt|srt)(?:\?[^\s"'<>]*)?(?=\s|$)/gi)) {
    out.push({ adapter: 'description-file', url: match[0] })
  }
  return out.slice(0, 3)
}

function wordsOf(cues: RawCue[], from: number, to: number): Set<string> {
  const set = new Set<string>()
  for (const c of cues) {
    if (c.start < from || c.start > to) continue
    for (const w of c.text.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/)) if (w.length > 3) set.add(w)
  }
  return set
}

/**
 * Same-episode check against an already obtained track: vocabulary overlap
 * in three windows (start / middle / end). Re-uploads, clips and other episodes
 * fail at least one window.
 */
export function sameEpisode(candidate: RawCue[], reference: RawCue[], durationSec: number): boolean {
  if (!reference.length) return true
  const windows = [[0, 300], [durationSec / 2 - 150, durationSec / 2 + 150], [durationSec - 400, durationSec - 60]]
  let passed = 0
  for (const [a, b] of windows) {
    const x = wordsOf(candidate, a, b)
    const y = wordsOf(reference, a, b)
    if (x.size < 15 || y.size < 15) { passed++; continue }
    let hit = 0
    for (const w of x) if (y.has(w)) hit++
    if (hit / Math.min(x.size, y.size) >= 0.35) passed++
  }
  return passed === windows.length
}

export async function fetchPublisher(
  candidate: PublisherCandidate,
  ctx: { videoId?: string; durationSec: number; reference?: RawCue[]; signal: AbortSignal },
): Promise<PublisherResult | null> {
  let response: Response
  try {
    response = await fetchPublicHttpUrl(candidate.url, {
      headers: { 'User-Agent': 'DailyListeningTranscript/2.0 (+personal study app)' },
      signal: ctx.signal,
    })
  } catch {
    return null
  }
  const body = await readLimited(response)
  if (!body) return null
  if (candidate.adapter === 'lexfridman') {
    if (!ctx.videoId) return null
    // The parser requires every paragraph to link to this exact video id.
    const rows = parsePublisherTranscript(body, ctx.videoId, ctx.durationSec)
    if (!rows.length) return null
    return {
      adapter: 'lexfridman', url: candidate.url, timed: true,
      track: { src: 'publisher', provider: 'lexfridman', cues: rows.map(r => ({ start: r.start, end: r.end, text: r.en })), wholeTrack: true, timed: true },
    }
  }
  const parsed = parseOfficialTranscript(body, response.headers.get('content-type') ?? '', candidate.url)
  if (!parsed?.sentences.length) return null
  const cues = parsed.sentences.map(s => ({ start: s.start, end: s.end, text: s.en }))
  if (parsed.timestampsUnaligned) {
    return {
      adapter: candidate.adapter, url: candidate.url, timed: false,
      track: { src: candidate.adapter === 'rss' ? 'rss' : 'publisher', provider: candidate.adapter, cues, wholeTrack: true, timed: false },
    }
  }
  const last = cues.reduce((m, c) => Math.max(m, c.end, c.start), 0)
  // A different media edit (ads inserted, intro cut) shifts the timeline; reject instead of mis-syncing.
  if (ctx.durationSec > 0 && (last > ctx.durationSec + Math.max(15, ctx.durationSec * 0.02)
    || last < ctx.durationSec * 0.6)) return null
  if (ctx.reference?.length && !sameEpisode(cues, ctx.reference, ctx.durationSec)) return null
  return {
    adapter: candidate.adapter, url: candidate.url, timed: true,
    track: { src: candidate.adapter === 'rss' ? 'rss' : 'publisher', provider: candidate.adapter, cues, wholeTrack: true, timed: true },
  }
}
