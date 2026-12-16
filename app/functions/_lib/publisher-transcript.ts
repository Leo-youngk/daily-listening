/** Only public, allowlisted creator transcripts; never request an arbitrary description URL.
 * Each paragraph must link to the exact same video, with independently verified timestamps. */
const MAX_TRANSCRIPT_BYTES = 3_000_000

export function transcriptUrlFromDescription(description = ''): string | null {
  const match = /(?:^|\s)https:\/\/lexfridman\.com\/([a-z0-9-]{1,140}-transcript)\/?(?=\s|$)/i.exec(description)
  return match ? `https://lexfridman.com/${match[1]}/` : null
}

function textOnly(html: string) {
  return html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"').replace(/&apos;/gi, "'").replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, code: string) => Number(code) <= 0x10ffff ? String.fromCodePoint(Number(code)) : '')
    .replace(/\s+/g, ' ').trim()
}

export function parsePublisherTranscript(html: string, videoId: string, duration: number) {
  const entries: Array<{ i: number; start: number; end: number; en: string; zh: string }> = []
  if (!Number.isFinite(duration) || duration <= 0) return []
  const rows = html.split(/<div\b[^>]*class="ts-segment"[^>]*>/i)
  for (const row of rows.slice(1)) {
    const link = /class="ts-timestamp"[^>]*>\s*<a\b[^>]*href="https:\/\/(?:www\.)?youtube\.com\/watch\?v=([\w-]{11})(?:&#0*38;|&amp;|&)t=(\d+)"/i.exec(row)
    const text = /class="ts-text"[^>]*>([\s\S]*?)<\/span>/i.exec(row)
    if (!link || link[1] !== videoId || !text) return []
    const start = Number(link[2])
    const en = textOnly(text[1])
    if (!en) continue
    const prev = entries.at(-1)
    if (start >= duration || (prev && start < prev.start)) return []
    if (prev && start === prev.start) {
      prev.en += ' ' + en
      continue
    }
    if (prev) prev.end = start
    entries.push({ i: entries.length, start, end: duration, en, zh: '' })
  }
  // Don't turn a partial page into a spurious hours-long final cue.
  if (!entries.length || entries[0].start > 180 || duration - entries.at(-1)!.start > 180) return []
  return entries
}

export async function fetchPublisherTranscript(description: string, videoId: string, duration: number, signal: AbortSignal) {
  const url = transcriptUrlFromDescription(description)
  if (!url) return []
  const response = await fetch(url, { redirect: 'error', signal })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_TRANSCRIPT_BYTES) return []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let html = '', bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.length
    if (bytes > MAX_TRANSCRIPT_BYTES) {
      await reader.cancel()
      return []
    }
    html += decoder.decode(value, { stream: true })
  }
  return parsePublisherTranscript(html + decoder.decode(), videoId, duration)
}
