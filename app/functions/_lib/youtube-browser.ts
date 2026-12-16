import puppeteer from '@cloudflare/puppeteer'
import type { BrowserWorker } from '@cloudflare/puppeteer'
import type { YoutubeImportPayload } from './youtube.ts'
import { parseYoutubeTranscriptDom } from './youtube.ts'

/** Only used after the lightweight caption requests fail. No video/audio is downloaded. */
export async function fetchBrowserYoutubeEpisode(videoId: string, binding: BrowserWorker): Promise<YoutubeImportPayload> {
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
    await page.waitForFunction(() => !!document.querySelector('#expand, #movie_player, ytd-video-description-transcript-section-renderer'), { timeout: 7_000 })
    await page.evaluate(() => (document.querySelector('#description-inline-expander #expand, #description #expand, #expand') as HTMLElement | null)?.click())
    await page.waitForFunction(() => !!document.querySelector('ytd-video-description-transcript-section-renderer button, button[aria-label="Show transcript"]') ||
      Array.from(document.querySelectorAll('button')).some(b => b.textContent?.trim() === 'Show transcript'), { timeout: 7_000 })
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('ytd-video-description-transcript-section-renderer button, button[aria-label="Show transcript"]')
        ?? Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Show transcript')
      button?.click()
    })
    await page.waitForFunction(() => !!document.querySelector('ytd-transcript-segment-renderer, yt-transcript-segment-view-model') ||
      (document.body.innerText.includes('Search transcript') && /\n\d+:(?:\d\d:)?\d\d\n/.test(document.body.innerText)), { timeout: 9_000 })
    const raw = await page.evaluate(() => {
      const player = (window as unknown as { ytInitialPlayerResponse?: {
        videoDetails?: { title?: string; author?: string; lengthSeconds?: string }
        captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: { languageCode?: string }[] } }
      } }).ytInitialPlayerResponse
      const panel = document.querySelector<HTMLElement>('ytd-transcript-renderer, ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]')
      const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
      const selected = panel?.querySelector<HTMLElement>('ytd-transcript-footer-renderer #label, ytd-transcript-footer-renderer yt-dropdown-menu')?.innerText.trim()
      // The search placeholder is not part of innerText on all YouTube layouts.
      // Read timed transcript rows in isolation, never comments or related videos.
      const rows: string[] = []
      for (const row of Array.from((panel ?? document).querySelectorAll<HTMLElement>('ytd-transcript-segment-renderer, yt-transcript-segment-view-model'))) {
        const time = row.querySelector<HTMLElement>('.segment-timestamp')?.innerText.trim()
          ?? row.innerText.match(/(?:^|\n)\s*(\d+:(?:\d\d:)?\d\d)\s*(?:\n|$)/)?.[1]
        const text = row.querySelector<HTMLElement>('.segment-text')?.innerText.trim()
        if (time && text) rows.push(time, text)
      }
      const isEnglish = selected ? /^English\b/i.test(selected) : !tracks.length || tracks.some(t => /^en(?:[-_]|$)/i.test(t.languageCode ?? ''))
      return JSON.stringify({
        title: player?.videoDetails?.title || document.title.replace(/ - YouTube$/, ''),
        author: player?.videoDetails?.author || '',
        duration: Number(player?.videoDetails?.lengthSeconds) || 0, isEnglish,
        body: rows.length ? ['Search transcript', ...rows].join('\n')
          : panel ? 'Search transcript\n' + panel.innerText : document.body.innerText,
      })
    })
    const data = JSON.parse(raw) as { title: string; author: string; duration: number; body: string; isEnglish?: boolean }
    if (data.isEnglish === false) throw new Error('未找到英文字幕')
    const marker = data.body.indexOf('Search transcript')
    const footer = data.author ? data.body.indexOf(`${data.title}\n${data.author}`, marker) : -1
    const transcriptBody = footer >= 0 ? data.body.slice(0, footer) : data.body
    const sentences = parseYoutubeTranscriptDom(transcriptBody, data.duration)
    // Some YouTube layouts flatten the metadata into spaces instead of separate lines.
    const last = sentences.at(-1)
    const suffix = data.author ? `${data.title} ${data.author}` : ''
    if (last && suffix && last.en.includes(suffix)) last.en = last.en.slice(0, last.en.indexOf(suffix)).trim()
    // Reject a virtualized/partly loaded panel rather than silently saving an incomplete episode.
    if (!sentences.length || (data.duration > 60 && sentences.at(-1)!.start < data.duration - 60)) {
      throw new Error('视频字幕尚未完整加载，请稍后重试')
    }
    return {
      videoId, title: data.title, author: data.author, duration: data.duration || sentences.at(-1)!.end,
      cover: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
      audioUrl: '', sentences, hasCaptions: true, captionSource: 'panel',
    }
  } finally { await browser.close().catch(() => {}) }
}
