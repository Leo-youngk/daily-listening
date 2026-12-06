import fc from 'fast-check'
import { afterEach, expect, it, vi } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import { readPodcastDirectory } from '../../src/lib/podcast-directory'
import { extractYoutubePageJson, parseYoutubeSearch } from '../../functions/_lib/youtube-search'
import { parseRssOrAtomXml, overEdgeRateLimit } from '../../functions/_lib/cf-ai'
import { memoryCaches } from '../helpers/audio-cache'
import type { ParsedBookResult } from '../../src/lib/book-parser.worker'

const ids = fc.uniqueArray(fc.nat({ max: 100000 }), { minLength: 1, maxLength: 50 })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('P33 podcast search deduplicates IDs, retains Apple share links when RSS is unavailable, and ignores unusable rows', () => {
  fc.assert(fc.property(ids, values => {
    const rows = values.map(collectionId => ({ collectionId, collectionName: `Show ${collectionId}`, collectionViewUrl: `https://podcasts.apple.com/podcast/id${collectionId}` }))
    const result = readPodcastDirectory({ results: [...rows, ...rows, {}, { collectionId: -1, feedUrl: 'javascript:alert(1)' }] })
    expect(result.map(row => row.id)).toEqual(values.map(String))
    expect(result.every(row => row.sourceUrl.startsWith('https://podcasts.apple.com/'))).toBe(true)
  }))
})

it('P34 YouTube search deduplicates valid importable videos and extracts JSON containing escaped braces', () => {
  fc.assert(fc.property(ids, fc.string(), (values, title) => {
    const rows = values.map(n => ({ videoRenderer: { videoId: String(n).padStart(11, '-'), title: { simpleText: title || 'Title' }, lengthText: { simpleText: '1:02' } } }))
    const data = { contents: { rows: [...rows, ...rows] }, title }
    const html = '<script>var ytInitialData = ' + JSON.stringify(data) + '; ignored {}</script>'
    expect(extractYoutubePageJson(html, 'ytInitialData')).toEqual(data)
    const result = parseYoutubeSearch(data)
    expect(result).toHaveLength(Math.min(20, values.length))
    expect(result.every(row => row.duration === 62 && row.url.endsWith(row.videoId))).toBe(true)
    expect(new Set(result.map(row => row.videoId)).size).toBe(result.length)
  }))
})

it('P35 RSS parsing preserves every playable enclosure and converts HH:MM:SS durations', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 59 }), fc.integer({ min: 0, max: 59 }), (h, m, s) => {
    const xml = `<rss><channel><title>Test</title><item><guid>one</guid><title>Episode</title><enclosure url="https://audio.example/one.mp3" type="audio/mpeg"/><itunes:duration>${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}</itunes:duration></item></channel></rss>`
    const result = parseRssOrAtomXml(xml, 'https://feed.example/rss')!
    expect(result.episodes).toHaveLength(1)
    expect(result.episodes[0].duration).toBe(h * 3600 + m * 60 + s)
    expect(result.episodes[0].audioUrl).toBe('https://audio.example/one.mp3')
  }))
})

it('P36 EPUB worker retains short spine chapters in their declared order, independent of archive order', async () => {
  vi.resetModules()
  let handler: ((event: { data: { id: number; name: string; buffer: ArrayBuffer } }) => void) | undefined
  let result: { id: number; ok: boolean; result: ParsedBookResult; error?: string } | undefined
  vi.stubGlobal('self', { set onmessage(value: typeof handler) { handler = value }, postMessage(value: typeof result) { result = value } })
  await import('../../src/lib/book-parser.worker')
  fc.assert(fc.property(fc.shuffledSubarray([0, 1, 2, 3, 4], { minLength: 5, maxLength: 5 }), order => {
    const files: Record<string, Uint8Array> = {
      'META-INF/container.xml': strToU8('<container><rootfile full-path="OEBPS/book.opf"/></container>'),
      'OEBPS/book.opf': strToU8(`<package><metadata><dc:title>Book</dc:title></metadata><manifest>${[4,3,2,1,0].map(i => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${order.map(i => `<itemref idref="c${i}"/>`).join('')}</spine></package>`),
    }
    for (let i = 4; i >= 0; i--) files[`OEBPS/c${i}.xhtml`] = strToU8(`<html><body><h1>Chapter ${i}</h1><p>Hi.</p></body></html>`)
    const zip = zipSync(files)
    handler!({ data: { id: 9, name: 'test.epub', buffer: zip.buffer as ArrayBuffer } })
    expect(result?.ok, result?.error).toBe(true)
    expect(result?.result.chapters.map(chapter => chapter.title)).toEqual(order.map(i => `Chapter ${i}`))
    expect(result?.result.chapters.every(chapter => chapter.paragraphs.includes('Hi.'))).toBe(true)
  }), { numRuns: 40 })
})

it('P37 strict distributed rate limiting has a counterexample: concurrent cache updates are not atomic', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async limit => {
    const cache = await memoryCaches().open('edge')
    vi.stubGlobal('caches', { default: cache })
    const checks = await Promise.all(Array.from({ length: limit + 1 }, () => overEdgeRateLimit('test', 'race', limit)))
    expect(checks.filter(limited => !limited)).toHaveLength(limit + 1)
    // Recorded limitation: the Cache API counter is best effort, not an atomic quota.
  }), { numRuns: 20 })
})
