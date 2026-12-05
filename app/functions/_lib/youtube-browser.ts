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
    await page.goto(`https://www.youtube.com/watch?v=${videoId}&hl=en`, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    await page.waitForFunction(() => !!document.getElementById('movie_player'), { timeout: 15_000 })
    await page.evaluate(() => (document.querySelector('#expand') as HTMLElement | null)?.click())
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('Show transcript')), { timeout: 15_000 })
    await page.evaluate(() => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Show transcript'))?.click())
    await page.waitForFunction(() => document.body.innerText.includes('Search transcript') && (document.body.innerText.match(/\n\d+:\d{2}\n/g) || []).length >= 2, { timeout: 15_000 })
    const raw = await page.evaluate(() => {
      const player = (window as unknown as { ytInitialPlayerResponse?: { videoDetails?: { title?: string; author?: string; lengthSeconds?: string } } }).ytInitialPlayerResponse
      return JSON.stringify({ title: player?.videoDetails?.title || document.title.replace(/ - YouTube$/, ''), author: player?.videoDetails?.author || '', duration: Number(player?.videoDetails?.lengthSeconds) || 0, body: document.body.innerText })
    })
    const data = JSON.parse(raw) as { title: string; author: string; duration: number; body: string }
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
      audioUrl: '', sentences, hasCaptions: true,
    }
  } finally { await browser.close().catch(() => {}) }
}
