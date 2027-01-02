// @vitest-environment node
import { readFileSync } from 'node:fs'
import { BufferSource, Input, MP4 } from 'mediabunny'
import { describe, expect, it, vi } from 'vitest'
import { probeAudio, probeMp3, recognizeWindow } from '../engine/src/lib/asr'
const front = new Uint8Array(readFileSync(new URL('./fixtures/podcast-synthetic.m4a', import.meta.url)))
const late = new Uint8Array(readFileSync(new URL('./fixtures/podcast-synthetic-late.m4a', import.meta.url)))
const url = 'https://publisher.example/episode.m4a'

function origin(file: Uint8Array, ranges = true, tag = '"v1"') {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init.headers).get('range') ?? '')
    const start = ranges && range ? Number(range[1]) : 0
    const end = ranges && range?.[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1
    if (start >= file.length) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${file.length}` } })
    return new Response(file.slice(start, end + 1), {
      status: ranges && range ? 206 : 200,
      headers: {
        'Content-Type': 'audio/mp4',
        'Content-Length': String(end - start + 1),
        ...(ranges && range ? { 'Content-Range': `bytes ${start}-${end}/${file.length}` } : {}),
        ETag: tag,
      },
    })
  })
}

describe('managed podcast AAC/M4A windows', () => {
  for (const [name, file, ranges] of [
    ['faststart', front, true],
    ['late-moov', late, true],
    ['no Range', front, false],
    ['late-moov without Range', late, false],
  ] as const) {
    it(`remuxes a seek window in ${name}, preserves timestamps and uses automatic language`, async () => {
      const fetcher = origin(file, ranges)
      const map = await probeAudio(url, fetcher)
      expect(map).toMatchObject({ kind: 'container', codec: 'aac', durationSec: expect.closeTo(12, 0), etag: '"v1"' })
      let clip: Uint8Array | undefined
      const run = vi.fn(async (_model: string, body: Record<string, unknown>) => {
        expect(body.language).toBeUndefined()
        expect(body.task).toBe('transcribe')
        clip = Uint8Array.from(atob(String(body.audio)), c => c.charCodeAt(0))
        return { segments: [{ start: 2.5, end: 3.4, text: '测试中文。' }, { start: 0, end: 0.1, text: 'overlap only' }] }
      })
      const result = await recognizeWindow(url, map, { start: 6, end: 9 }, { run }, fetcher)
      expect(run).toHaveBeenCalledTimes(1)
      expect(clip).toBeDefined()
      const input = new Input({ formats: [MP4], source: new BufferSource(clip!) })
      const track = await input.getPrimaryAudioTrack()
      expect(await track?.getCodec()).toBe('aac')
      expect(await track?.computeDuration()).toBeGreaterThan(6)
      expect(await track?.computeDuration()).toBeLessThan(8)
      input.dispose()
      expect(result.cues).toHaveLength(1)
      expect(result.cues[0].text).toBe('测试中文。')
      expect(result.cues[0].start).toBeGreaterThan(6)
      expect(result.cues[0].end).toBeLessThan(9)
    })
  }

  it('reuses the publisher-validated final CDN URL and falls back when it expires', async () => {
    const cdn = 'https://cdn.example/episode.m4a'
    const fetch = origin(front)
    const redirected = vi.fn(async (target: string, init: RequestInit) => {
      const response = await fetch(target, init)
      Object.defineProperty(response, 'url', { value: cdn })
      return response
    })
    const map = await probeAudio(url, redirected)
    expect(map).toMatchObject({ kind: 'container', url: cdn })
    const expired = vi.fn(async (target: string, init: RequestInit) => {
      if (target === cdn) return new Response(null, { status: 403 })
      return redirected(target, init)
    })
    const run = vi.fn(async () => ({ segments: [{ start: 2.5, end: 3.4, text: 'test speech' }] }))
    const result = await recognizeWindow(url, map, { start: 6, end: 9 }, { run }, expired)
    expect(expired.mock.calls[0][0]).toBe(cdn)
    expect(expired.mock.calls[1][0]).toBe(url)
    expect(result.cues).toHaveLength(1)
  })

  it('detects enclosure identity changes without submitting mixed audio to AI', async () => {
    const map = await probeAudio(url, origin(front))
    const run = vi.fn()
    await expect(recognizeWindow(url, map, { start: 6, end: 9 }, { run }, origin(front, true, '"v2"')))
      .rejects.toMatchObject({ code: 'source_changed' })
    expect(run).not.toHaveBeenCalled()
  })

  it('cancels a range-ignoring response without reading a whole file in MP3 probe', async () => {
    let canceled = false
    const body = new ReadableStream<Uint8Array>({ pull() {}, cancel() { canceled = true } })
    await expect(probeMp3(url, async () => new Response(body, {
      status: 200, headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '80000000' },
    }))).rejects.toMatchObject({ code: 'range_unsupported' })
    expect(canceled).toBe(true)
  })
})
