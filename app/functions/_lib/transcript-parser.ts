/**
 * Zero-dependency Podcasting 2.0 official transcript parser (SRT, WebVTT, JSON, Plain Text).
 * Prioritizing official RSS <podcast:transcript> eliminates Whisper truncation and
 * gives instant, accurate full-episode English subtitles for 60-120+ minute podcasts.
 */

export interface OfficialTranscriptSentence {
  i: number
  start: number
  end: number
  en: string
  zh: string
}

export interface ParsedOfficialTranscript {
  sentences: OfficialTranscriptSentence[]
  timestampsUnaligned: boolean
}

function parseTimestampToSeconds(raw: string): number {
  const clean = raw.trim().replace(',', '.')
  const parts = clean.split(':').map(Number)
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return -1
  if (parts.length === 3) return Number((parts[0] * 3600 + parts[1] * 60 + parts[2]).toFixed(2))
  if (parts.length === 2) return Number((parts[0] * 60 + parts[1]).toFixed(2))
  if (parts.length === 1) return Number(parts[0].toFixed(2))
  return -1
}

function cleanCueText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseSrtOrVtt(raw: string): OfficialTranscriptSentence[] {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const blocks = normalized.split(/\n{2,}/)
  const out: OfficialTranscriptSentence[] = []

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean)
    if (!lines.length) continue
    if (/^WEBVTT\b/i.test(lines[0]) || /^NOTE\b/i.test(lines[0]) || /^STYLE\b/i.test(lines[0])) continue

    const timeLineIdx = lines.findIndex(line => line.includes('-->'))
    if (timeLineIdx < 0) continue

    const timeMatch = /(\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?/.exec(lines[timeLineIdx])
    if (!timeMatch) continue
    const [startRaw, endRaw] = timeMatch[0].split('-->').map(s => s.trim())
    const start = parseTimestampToSeconds(startRaw)
    const end = parseTimestampToSeconds(endRaw)
    if (start < 0 || end < 0) continue

    const text = cleanCueText(lines.slice(timeLineIdx + 1).join(' '))
    if (!text) continue

    const prev = out[out.length - 1]
    if (prev && prev.en === text && Math.abs(prev.start - start) < 0.5) continue

    out.push({
      i: out.length,
      start,
      end: Math.max(start, end),
      en: text,
      zh: '',
    })
  }
  return out
}

export function parsePodcastJsonTranscript(raw: string): ParsedOfficialTranscript | null {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const record = data as { segments?: unknown; cues?: unknown; results?: unknown }
  const list = Array.isArray(record.segments)
    ? record.segments
    : Array.isArray(record.cues)
      ? record.cues
      : Array.isArray(data)
        ? data
        : null
  if (!list) return null

  const out: OfficialTranscriptSentence[] = []
  let hasValidTimestamps = true
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const rawText = typeof row.body === 'string'
      ? row.body
      : typeof row.text === 'string'
        ? row.text
        : typeof row.en === 'string'
          ? row.en
          : ''
    const en = cleanCueText(rawText)
    if (!en) continue
    const startVal = Number(row.startTime ?? row.start ?? NaN)
    const endVal = Number(row.endTime ?? row.end ?? NaN)
    const validTime = Number.isFinite(startVal) && startVal >= 0 && (!out.length || startVal >= out.at(-1)!.start)
    if (!validTime) hasValidTimestamps = false
    const start = validTime ? Number(startVal.toFixed(2)) : 0
    const end = validTime && Number.isFinite(endVal) && endVal >= start
      ? Number(endVal.toFixed(2))
      : start
    out.push({ i: out.length, start, end, en, zh: '' })
  }
  if (!out.length) return null
  return { sentences: hasValidTimestamps ? out : out.map(row => ({ ...row, start: 0, end: 0 })), timestampsUnaligned: !hasValidTimestamps }
}

export function parseOfficialTranscript(raw: string, contentType = '', url = ''): ParsedOfficialTranscript | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ct = contentType.toLowerCase()
  const lowerUrl = url.toLowerCase()

  // Reject HTML error pages masquerading as transcripts
  if (ct.includes('text/html') || /^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    return null
  }

  if (ct.includes('json') || lowerUrl.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const jsonParsed = parsePodcastJsonTranscript(trimmed)
    return jsonParsed
  }

  if (
    ct.includes('vtt')
    || ct.includes('srt')
    || ct.includes('subrip')
    || /\.(vtt|srt)(\?|$)/i.test(lowerUrl)
    || trimmed.startsWith('WEBVTT')
    || trimmed.includes('-->')
  ) {
    const cues = parseSrtOrVtt(trimmed)
    return cues.length ? { sentences: cues, timestampsUnaligned: false } : null
  }

  // Plain text transcript: preserve text honestly without fabricating timestamps
  const plainSentences = trimmed
    .replace(/\r\n?/g, '\n')
    .split(/(?<=[.!?])\s+|\n{2,}/)
    .map(cleanCueText)
    .filter(s => s.length >= 2)
    .slice(0, 3000)

  if (!plainSentences.length) return null
  return {
    sentences: plainSentences.map((en, i) => ({ i, start: 0, end: 0, en, zh: '' })),
    timestampsUnaligned: true,
  }
}
