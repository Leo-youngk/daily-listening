import 'fake-indexeddb/auto'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseRssOrAtomXml } from '../functions/_lib/cf-ai'
import { parseOfficialTranscript } from '../functions/_lib/transcript-parser'
import { findMp3FrameSyncOffset, onRequestPost as transcribeEndpoint } from '../functions/api/ai/transcribe-podcast'
import { isAllowedProxiedAudioMime, onRequestGet as audioProxyGet } from '../functions/api/podcasts/audio-proxy'
import { onRequestGet as youtubeSearchGet } from '../functions/api/youtube/search'
import { mergeTranscriptSegments } from '../src/lib/audio-segmenter'
import { exportBackup, importBackup } from '../src/lib/backup'
import { db } from '../src/lib/db'
import type { CardRecord } from '../src/lib/db'
import { previewCache } from '../../server'

const dummyAssets = { fetch: async () => new Response(null, { status: 404 }) }

beforeEach(async () => {
  localStorage.clear()
  await db.delete()
  await db.open()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Official RSS <podcast:transcript> & Long Audio Transcription', () => {
  it('extracts best <podcast:transcript> URL from RSS XML and parses VTT/SRT/JSON/plain text cleanly', () => {
    const rss = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <title>Deep Dive</title>
          <item>
            <title>Long Episode</title>
            <guid>ep-1</guid>
            <enclosure url="https://cdn.example/ep1.mp3" type="audio/mpeg" />
            <podcast:transcript url="https://cdn.example/ep1.html" type="text/html" />
            <podcast:transcript url="https://cdn.example/ep1.vtt" type="text/vtt" language="en" />
          </item>
        </channel>
      </rss>`
    const parsed = parseRssOrAtomXml(rss, 'https://cdn.example/feed.xml')
    expect(parsed?.episodes[0].transcriptUrl).toBe('https://cdn.example/ep1.vtt')

    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.500
Welcome to the show.

00:00:04.500 --> 00:00:09.250
<b>Today</b> we talk about audio.`
    const vttParsed = parseOfficialTranscript(vtt, 'text/vtt', 'https://cdn.example/ep1.vtt')
    expect(vttParsed?.timestampsUnaligned).toBe(false)
    expect(vttParsed?.sentences).toHaveLength(2)
    expect(vttParsed?.sentences[1]).toMatchObject({ start: 4.5, end: 9.25, en: 'Today we talk about audio.' })

    // Plain text marks timestampsUnaligned=true and never fabricates fake 4s timestamps
    const plain = parseOfficialTranscript('First sentence here. Second sentence follows.', 'text/plain', 'https://cdn.example/ep1.txt')
    expect(plain?.timestampsUnaligned).toBe(true)
    expect(plain?.sentences.every(s => s.start === 0 && s.end === 0)).toBe(true)

    // HTML error pages are rejected
    expect(parseOfficialTranscript('<!doctype html><html><body>404</body></html>', 'text/html')).toBeNull()
  })

  it('transcribe-podcast prioritizes official transcriptUrl, decouples translation with skipTranslation=true, and never fabricates 4s timestamps', async () => {
    const aiRun = vi.fn().mockResolvedValue({ text: 'First spoken line. Second spoken line.' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input)
      if (url.endsWith('.srt')) {
        return new Response('1\n00:00:00,000 --> 00:00:03,000\nOfficial caption line.\n', {
          status: 200,
          headers: { 'Content-Type': 'application/x-subrip' },
        })
      }
      return new Response(new Uint8Array(4096).fill(1), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '4096' },
      })
    })

    // 1) Official transcriptUrl wins without calling Whisper
    const officialRes = await transcribeEndpoint({
      request: new Request('https://daily.example/api/ai/transcribe-podcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioUrl: 'https://cdn.example/ep.mp3',
          transcriptUrl: 'https://cdn.example/ep.srt',
          skipTranslation: true,
          title: 'Official Ep',
        }),
      }),
      env: { AI: { run: aiRun }, ASSETS: dummyAssets },
      waitUntil: () => {},
    })
    const officialBody = await officialRes.json() as { sentences: Array<{ en: string; zh: string }>; source: string; timestampsUnaligned: boolean }
    expect(officialRes.status).toBe(200)
    expect(officialBody.source).toBe('official')
    expect(officialBody.timestampsUnaligned).toBe(false)
    expect(officialBody.sentences[0]).toMatchObject({ en: 'Official caption line.', zh: '' })
    expect(aiRun).not.toHaveBeenCalled()

    // 2) Whisper text-only fallback sets timestampsUnaligned=true (no fake 0, 4, 8s timestamps) and skips LLM translation
    const asrRes = await transcribeEndpoint({
      request: new Request('https://daily.example/api/ai/transcribe-podcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioUrl: 'https://cdn.example/ep.mp3',
          skipTranslation: true,
          title: 'ASR Ep',
        }),
      }),
      env: { AI: { run: aiRun }, ASSETS: dummyAssets },
      waitUntil: () => {},
    })
    const asrBody = await asrRes.json() as { sentences: Array<{ start: number; end: number; en: string; zh: string }>; timestampsUnaligned: boolean }
    expect(asrRes.status).toBe(200)
    expect(asrBody.timestampsUnaligned).toBe(true)
    expect(asrBody.sentences).toHaveLength(2)
    expect(asrBody.sentences[1].start).toBe(0)
    expect(asrBody.sentences[1].end).toBe(0)
    expect(asrBody.sentences[0].zh).toBe('')
    expect(aiRun).toHaveBeenCalledTimes(1)
    fetchSpy.mockRestore()
  })

  it('merges overlapping transcript segments cleanly and locates MP3 frame sync headers', () => {
    const merged = mergeTranscriptSegments(
      [
        { i: 0, start: 0, end: 5, en: 'Welcome everyone.', zh: '欢迎大家。' },
        { i: 1, start: 267, end: 270, en: 'Now let us look at the second part.', zh: '' },
      ],
      [
        { i: 0, start: 267.2, end: 270.1, en: 'Now let us look at the second part.', zh: '' },
        { i: 1, start: 270.5, end: 276, en: 'Here is the key insight.', zh: '' },
      ],
    )
    expect(merged.map(s => s.i)).toEqual([0, 1, 2])
    expect(merged.map(s => s.en)).toEqual([
      'Welcome everyone.',
      'Now let us look at the second part.',
      'Here is the key insight.',
    ])

    const bytes = new Uint8Array(32)
    bytes[10] = 0xff
    bytes[11] = 0xfb // MPEG1 Layer III sync
    bytes[12] = 0x90 // valid bitrate & sample rate
    expect(findMp3FrameSyncOffset(bytes)).toBe(10)
  })
})

describe('audio-proxy XSS hardening & YouTube search empty-cache protection', () => {
  it('blocks HTML/SVG/JS MIME types with 415 and sets nosniff + CSP sandbox on valid audio', async () => {
    expect(isAllowedProxiedAudioMime('audio/mpeg')).toBe(true)
    expect(isAllowedProxiedAudioMime('audio/mp4; codecs="mp4a.40.2"')).toBe(true)
    expect(isAllowedProxiedAudioMime('text/html; charset=utf-8')).toBe(false)
    expect(isAllowedProxiedAudioMime('image/svg+xml')).toBe(false)
    expect(isAllowedProxiedAudioMime('application/javascript')).toBe(false)

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }))

    const env = { ASSETS: dummyAssets }
    const xssRes = await audioProxyGet({
      request: new Request('https://daily.example/api/podcasts/audio-proxy?url=https://evil.example/a.mp3'),
      env,
      waitUntil: () => {},
    })
    expect(xssRes.status).toBe(415)
    expect(xssRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(xssRes.headers.get('content-security-policy')).toBe('sandbox')

    const audioRes = await audioProxyGet({
      request: new Request('https://daily.example/api/podcasts/audio-proxy?url=https://cdn.example/ok.mp3'),
      env,
      waitUntil: () => {},
    })
    expect(audioRes.status).toBe(200)
    expect(audioRes.headers.get('content-type')).toBe('audio/mpeg')
    expect(audioRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(audioRes.headers.get('content-security-policy')).toBe('sandbox')
    expect(audioRes.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    fetchSpy.mockRestore()
  })

  it('never caches empty YouTube search results and returns 429 on upstream rate limit', async () => {
    const cache = previewCache()
    const env = { CACHE: cache, ASSETS: dummyAssets }
    const waitPromises: Promise<unknown>[] = []

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('var ytInitialData = {"contents":{}};', { status: 200 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'Retry-After': '20' } }))

    const req = () => new Request('https://daily.example/api/youtube/search?q=transient-empty')
    const emptyRes = await youtubeSearchGet({ request: req(), env, waitUntil: p => { waitPromises.push(p) } })
    await Promise.all(waitPromises)
    expect(emptyRes.status).toBe(200)
    expect(emptyRes.headers.get('cache-control')).toBe('no-store')
    expect(await emptyRes.json()).toEqual({ results: [], code: 'no_results' })

    // Second call MUST NOT hit cache; it hits upstream and surfaces 429 rate_limited cleanly
    const rateRes = await youtubeSearchGet({ request: req(), env, waitUntil: p => { waitPromises.push(p) } })
    expect(rateRes.status).toBe(429)
    expect(await rateRes.json()).toMatchObject({ code: 'rate_limited' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    fetchSpy.mockRestore()
  })
})

describe('Backup FSRS non-clobbering & subtitleTranslations preservation', () => {
  it('never overwrites newer FSRS cards with older backups while merging missing contexts and translations', async () => {
    const newerLocalCard: CardRecord = {
      term: 'resilient',
      kind: 'word',
      inBook: true,
      status: 'learning',
      due: 50000,
      stability: 14.5,
      difficulty: 4.2,
      elapsed_days: 5,
      scheduled_days: 14,
      learning_steps: 0,
      reps: 6,
      lapses: 0,
      state: 2,
      last_review: 2000,
      meaning: '有韧性的',
      phonetic: 'rɪˈzɪliənt',
      contexts: [{ slug: 'ep1', i: 0, en: 'Local sentence.', start: 0, end: 3 }],
      addedAt: 100,
      updatedAt: 2000,
    }
    await db.cards.put(newerLocalCard)

    const olderBackupCard: CardRecord = {
      ...newerLocalCard,
      stability: 1.2,
      reps: 1,
      last_review: 500,
      updatedAt: 500,
      contexts: [{ slug: 'ep2', i: 1, en: 'Backup sentence.', start: 4, end: 7 }],
    }

    const oldBackup = {
      format: 'daily-listening-backup',
      version: 2,
      exportedAt: new Date(500).toISOString(),
      cards: [olderBackupCard, olderBackupCard], // duplicate card in backup
      reviews: [],
      local: {},
      books: [],
      bookChapters: [],
      notes: [],
      episodes: [],
      subtitleTranslations: [{
        episodeId: 'ep1',
        sentenceId: 0,
        sourceTextHash: 'abc',
        sourceRevision: 'rev1',
        targetLanguage: 'zh-CN',
        translation: '本地句子的中文。',
        provider: 'ling',
        model: 'Ling-3.1-flash',
        promptVersion: 'zh-jsonl-v3',
        updatedAt: 1500,
      }],
    }

    await importBackup(JSON.stringify(oldBackup))
    const merged = await db.cards.get('resilient')
    // Newer FSRS state MUST be preserved
    expect(merged?.reps).toBe(6)
    expect(merged?.stability).toBe(14.5)
    expect(merged?.updatedAt).toBe(2000)
    // Contexts union-merged without duplicates
    expect(merged?.contexts).toHaveLength(2)

    // Subtitle translations imported and exported cleanly
    const tr = await db.subtitleTranslations.get(['ep1', 0, 'zh-CN'])
    expect(tr?.translation).toBe('本地句子的中文。')
    const exportedText = await (await exportBackup()).text()
    expect(exportedText).toContain('本地句子的中文。')
  })
})

describe('Review FSRS write-before-advance safety', () => {
  it('awaits FSRS write before advancing on new word learning and allows retry without inflating counts on failure', async () => {
    const addToReview = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce(undefined)
    const rate = vi.fn().mockResolvedValue(undefined)
    vi.resetModules()
    vi.doMock('../src/store/PlayerContext', () => ({ usePlayer: () => ({ pause: () => {} }) }))
    vi.doMock('../src/lib/db', () => ({ db: { cards: { toArray: async () => [], get: async () => undefined } } }))
    vi.doMock('../src/lib/srs', () => ({
      dueCards: async () => [],
      introducedToday: async () => 0,
      markKnown: vi.fn(),
      GRADES: [],
      Rating: { Again: 1, Hard: 2, Good: 3, Easy: 4 },
      LEARN_AHEAD_MS: 1000,
      formatInterval: () => '',
      addToReview,
      rate,
      previewDue: vi.fn(),
    }))
    vi.doMock('../src/lib/wordbook', () => ({
      loadWordbook: async () => [
        { word: 'mitigate', zh: '缓解', ph: 'ˈmɪtɪɡeɪt', rank: 1, tier: 6, index: 0 },
        { word: 'coherent', zh: '连贯的', ph: 'kəʊˈhɪərənt', rank: 2, tier: 6, index: 1 },
      ],
      loadWordbookMap: async () => new Map([
        ['mitigate', { word: 'mitigate', zh: '缓解', ph: 'ˈmɪtɪɡeɪt', rank: 1, tier: 6, index: 0 }],
        ['coherent', { word: 'coherent', zh: '连贯的', ph: 'kəʊˈhɪərənt', rank: 2, tier: 6, index: 1 }],
      ]),
      examplesFor: async () => { throw new Error('network down') }, // verifies clip/example failure degrades gracefully!
      clipUrl: async () => '',
    }))
    vi.doMock('../src/lib/clips', () => ({
      speakWord: () => {}, stopClip: () => {}, playClip: async () => {}, prefetchClip: () => {},
    }))

    const { default: Review } = await import('../src/pages/Review')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.append(host)
    const root: Root = createRoot(host)
    const click = async (label: string) => {
      const btn = [...host.querySelectorAll('button')].find(b => b.textContent === label)!
      expect(btn).toBeTruthy()
      await act(async () => btn.click())
    }

    try {
      await act(async () => root.render(createElement(Review)))
      await click('开始')
      expect(host.querySelector('.review-word')?.textContent).toBe('mitigate')
      await click('不认识')
      await click('记住了，下一个')
      // Write failed: MUST remain on 'mitigate' and show error alert!
      expect(host.querySelector('.review-word')?.textContent).toBe('mitigate')
      expect(host.querySelector('[role=alert]')?.textContent).toContain('保存失败')
      expect(rate).not.toHaveBeenCalled()

      // Retry succeeds -> now advances cleanly to 'coherent'
      await click('记住了，下一个')
      expect(addToReview).toHaveBeenCalledTimes(2)
      expect(rate).toHaveBeenCalledTimes(1)
      expect(host.querySelector('.review-word')?.textContent).toBe('coherent')
    } finally {
      await act(async () => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
      vi.doUnmock('../src/store/PlayerContext')
      vi.doUnmock('../src/lib/db')
      vi.doUnmock('../src/lib/srs')
      vi.doUnmock('../src/lib/wordbook')
      vi.doUnmock('../src/lib/clips')
    }
  })
})
