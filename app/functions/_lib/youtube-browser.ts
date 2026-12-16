import puppeteer from '@cloudflare/puppeteer'
import type { BrowserWorker } from '@cloudflare/puppeteer'
import type { YoutubeImportPayload, YoutubeSentence } from './youtube.ts'
import { parseYoutubeTranscriptDom, parseYoutubeTranscriptRows } from './youtube.ts'

interface TranscriptSnapshot {
  title: string
  author: string
  duration: number
  body: string
  renderedTitle?: string
  panelText?: string
  rows?: Array<[string, string]>
  isEnglish?: boolean
}

function captureTranscript(): string {
  const player = (window as unknown as { ytInitialPlayerResponse?: {
    videoDetails?: { title?: string; author?: string; lengthSeconds?: string }
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: { languageCode?: string }[] } }
  } }).ytInitialPlayerResponse
  const panel = document.querySelector<HTMLElement>('ytd-transcript-renderer, ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]')
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
  const selected = panel?.querySelector<HTMLElement>('ytd-transcript-footer-renderer #label, ytd-transcript-footer-renderer yt-dropdown-menu')?.innerText.trim()
  const rows: Array<[string, string]> = []
  for (const row of Array.from((panel ?? document).querySelectorAll<HTMLElement>('ytd-transcript-segment-renderer, yt-transcript-segment-view-model'))) {
    const time = row.querySelector<HTMLElement>('.segment-timestamp, [class*="segmentTimestamp"]')?.innerText.trim()
    const text = row.querySelector<HTMLElement>('.segment-text, [class*="segmentText"]')?.innerText.trim()
    if (time && text) rows.push([time, text])
  }
  const isEnglish = selected ? /^English\b/i.test(selected) : !tracks.length || tracks.some(t => /^en(?:[-_]|$)/i.test(t.languageCode ?? ''))
  const bodyText = document.body.innerText
  const bodyMarker = bodyText.indexOf('Search transcript')
  const panelText = panel?.innerText
  return JSON.stringify({
    title: player?.videoDetails?.title || document.title.replace(/ - YouTube$/, ''),
    renderedTitle: document.querySelector<HTMLElement>('ytd-watch-metadata h1, #info-contents h1')?.innerText.trim()
      || document.title.replace(/ - YouTube$/, ''),
    author: player?.videoDetails?.author || document.querySelector<HTMLElement>('ytd-watch-metadata #owner #channel-name')?.innerText.trim() || '',
    duration: Number(player?.videoDetails?.lengthSeconds) || (document.querySelector('video')?.duration || 0), isEnglish,
    rows, panelText,
    // Retain the previous visible, populated transcript as a fallback. A
    // virtualized row list doesn't necessarily contain everything the page exposes.
    body: bodyMarker >= 0 ? bodyText.slice(bodyMarker) : '',
  } satisfies TranscriptSnapshot)
}

/** Text fallbacks can run past the panel into the watch-page heading.
 * Restrict cleanup to a terminal UI signature, never a title quoted in speech. */
function trimWatchFooter(last: YoutubeSentence, raw: string, data: TranscriptSnapshot) {
  const count = /\s+[\d,.]+\s?[KMB]?\s+subscribers?$/i.exec(last.en)
  const end = count ? last.en.slice(0, count.index) : last.en
  const titles = [data.title, data.renderedTitle]
  // On A/B-tested videos the heading differs from the player title. If it
  // wasn't mounted yet, the visible title / owner / count rows still identify it.
  if (count && data.author) {
    const lines = raw.slice(-4096).split('\n').map(s => s.trim()).filter(Boolean)
    const i = lines.lastIndexOf(count[0].trim())
    if (i >= 2 && lines[i - 1] === data.author && !/^\d+(:\d\d)+$/.test(lines[i - 2])) titles.push(lines[i - 2])
  }
  for (const title of titles) {
    if (!title) continue
    const heading = title.replace(/\s+/g, ' ').trim()
    const at = (' ' + end).lastIndexOf(' ' + heading + ' ')
    // A timed row consisting entirely of the title may itself be spoken.
    if (at <= 0) continue
    const owner = end.slice(at + heading.length + 1)
    if (data.author && owner !== data.author) continue
    if (!data.author && (!count || !owner || owner.length > 100)) continue
    if (count || raw.includes('\n' + title + '\n' + owner)) {
      last.en = last.en.slice(0, at).trimEnd()
      return
    }
  }
}

function bestSnapshot(
  data: TranscriptSnapshot, fallbackDuration: number,
): { sentences: YoutubeSentence[]; partial: boolean; duration: number } {
  if (data.isEnglish === false) throw new Error('未找到英文字幕')
  const duration = [data.duration, fallbackDuration].find(value => Number.isFinite(value) && value > 0) ?? 0
  const panel = data.panelText
    ? data.panelText.includes('Search transcript') ? data.panelText : 'Search transcript\n' + data.panelText
    : ''
  const candidates = [
    parseYoutubeTranscriptRows(data.rows ?? [], duration),
    ...[panel, data.body].filter(Boolean).map(body => {
      const sentences = parseYoutubeTranscriptDom(body, duration)
      const last = sentences.at(-1)
      if (last) trimWatchFooter(last, body, data)
      return sentences.filter(s => s.en && (!duration || s.start < duration))
    }),
  ].filter(sentences => sentences.length).map(sentences => {
    const last = sentences.at(-1)!
    // Do not pretend the last incomplete cue extends to the end of the video.
    const partial = !duration || sentences[0].start > 60 || (duration > 60 && last.start < duration - 60)
    if (partial) last.end = Math.min(last.end, last.start + 6, duration || Infinity)
    const coverage = last.start - sentences[0].start
    return { sentences, partial, coverage, duration }
  })
  candidates.sort((a, b) => Number(a.partial) - Number(b.partial) || b.coverage - a.coverage || b.sentences.length - a.sentences.length)
  return candidates[0] ?? { sentences: [], partial: true, duration }
}

/** Only used after lightweight caption requests fail. No video/audio is downloaded. */
export async function fetchBrowserYoutubeEpisode(videoId: string, binding: BrowserWorker, fallbackDuration = 0): Promise<YoutubeImportPayload> {
  const limits = await puppeteer.limits(binding)
  if (!limits.allowedBrowserAcquisitions) throw new Error('视频字幕获取繁忙，请稍后重试')
  const browser = await puppeteer.launch(binding)
  try {
    const page = await browser.newPage()
    await page.setRequestInterception(true)
    page.on('request', request => {
      const task = ['image', 'font', 'media'].includes(request.resourceType()) ? request.abort() : request.continue()
      void task.catch(() => {})
    })
    await page.goto(`https://www.youtube.com/watch?v=${videoId}&hl=en`, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.waitForFunction(() => !!document.querySelector('#movie_player'), { timeout: 7_000 })
    await page.evaluate(() => (document.querySelector('#description-inline-expander #expand, #description #expand, #expand') as HTMLElement | null)?.click())
    await page.waitForFunction(() => !!document.querySelector('button[aria-label="Show transcript"]') ||
      Array.from(document.querySelectorAll('button')).some(b => b.textContent?.trim() === 'Show transcript'), { timeout: 7_000 })
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('button[aria-label="Show transcript"]')
        ?? Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Show transcript')
      button?.click()
    })
    await page.waitForFunction(() => {
      const body = document.body.innerText
      const marker = body.indexOf('Search transcript')
      if (marker >= 0 && (body.slice(marker).match(/\n\d+:(?:\d\d:)?\d\d\n/g) ?? []).length >= 2) return true
      const rows = document.querySelectorAll<HTMLElement>('ytd-transcript-segment-renderer, yt-transcript-segment-view-model')
      return Array.from(rows).some(row => !!row.innerText.trim() && /\d+:(?:\d\d:)?\d\d/.test(row.innerText))
    }, { timeout: 9_000 })
    let data = JSON.parse(await page.evaluate(captureTranscript)) as TranscriptSnapshot
    let best = bestSnapshot(data, fallbackDuration)
    if (best.partial) {
      // The panel shell or a virtualized prefix can render before the remaining cues.
      await new Promise(resolve => setTimeout(resolve, 850))
      const next = await page.evaluate(captureTranscript).then(raw => JSON.parse(raw) as TranscriptSnapshot).catch(() => null)
      if (next && next.isEnglish !== false) {
        const candidate = bestSnapshot(next, fallbackDuration)
        if (candidate.sentences.length && (!candidate.partial ||
          (candidate.sentences[0].start <= (best.sentences[0]?.start ?? Infinity) &&
          candidate.sentences.at(-1)!.end >= (best.sentences.at(-1)?.end ?? 0) &&
          candidate.sentences.length >= best.sentences.length))) {
          data = next
          best = candidate
        }
      }
    }
    const { sentences, duration, partial } = best
    if (!sentences.length) throw new Error('视频字幕尚未完整加载，请稍后重试')
    return {
      videoId, title: data.title, author: data.author, duration,
      cover: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
      audioUrl: '', sentences, hasCaptions: true, captionSource: 'panel',
      ...(partial ? { transcriptPartial: true, captionIssue: 'partial' } : {}),
    }
  } finally { await browser.close().catch(() => {}) }
}
