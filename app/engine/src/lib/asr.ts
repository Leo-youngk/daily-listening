/**
 * Gap-only speech recognition for podcast audio (MP3 and AAC/M4A).
 *
 * The media is probed once (ID3 size, first frame, Xing/Info/VBRI header) to map
 * time to byte offsets, so any missing window can be fetched and recognized
 * directly — no replay from 0:00, no player involvement.
 */
import { ADTS, MP3, MP4, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink, Input, Mp3OutputFormat, Mp4OutputFormat, Output, UrlSource } from 'mediabunny'
import { completeMp3Frames } from '../../../functions/_lib/mp3-frames.ts'
import type { CoverageInterval } from '../../../shared/engine-protocol.ts'
import type { RawCue } from './captions.ts'
import type { AiBinding } from './providers.ts'

export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo'
export const SEGMENT_SEC = 150
export const OVERLAP_SEC = 2

export interface Mp3Map {
  kind: 'cbr' | 'xing'
  audioStart: number
  /** End of audio frames (excludes trailing tags). */
  totalBytes: number
  /** Size of the whole file, used to detect a changed media version. */
  fileSize: number
  bitrate: number
  durationSec: number
  /** Xing TOC (100 entries, 0..255) for VBR files. */
  toc?: number[]
  etag?: string
  /** Final URL after tracking redirects; reused for later ranges when the CDN allows it. */
  url?: string
}

/** A real sample table / packet timeline, not a bitrate estimate. The old MP3 map stays compatible. */
export interface ContainerMap {
  kind: 'container'
  codec: 'aac' | 'mp3'
  durationSec: number
  fileSize?: number
  etag?: string
  /** A validated final CDN URL; re-resolve the original enclosure when it expires. */
  url?: string
}
export type AudioMap = Mp3Map | ContainerMap
type AudioFetcher = (url: string, init: RequestInit) => Promise<Response>
const MAX_CLIP_BYTES = 10 * 1024 * 1024
const MAX_SEQUENTIAL_BYTES = 64 * 1024 * 1024
const MAX_MEDIA_SECONDS = 24 * 60 * 60

const MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const RATES = [44_100, 48_000, 32_000]

export class AsrError extends Error {
  code: 'unsupported_format' | 'range_unsupported' | 'source_changed' | 'source_error' | 'quota' | 'rate_limit' | 'model_error' | 'empty'
  retryable: boolean
  constructor(code: AsrError['code'], retryable = false) {
    super(code)
    this.code = code
    this.retryable = retryable
  }
}

function header(bytes: Uint8Array, at: number) {
  if (bytes[at] !== 0xff || (bytes[at + 1] & 0xe6) !== 0xe2) return null
  const version = (bytes[at + 1] >> 3) & 3
  if (version === 1) return null
  const bitrate = (version === 3 ? MPEG1 : MPEG2)[bytes[at + 2] >> 4] * 1000
  const sampleRate = RATES[(bytes[at + 2] >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
  if (!bitrate || !sampleRate) return null
  const samples = version === 3 ? 1152 : 576
  const mono = (bytes[at + 3] >> 6) === 3
  const size = Math.floor(samples * bitrate / 8 / sampleRate) + ((bytes[at + 2] >> 1) & 1)
  return { version, bitrate, sampleRate, samples, mono, size }
}

/** Build the time↔byte map from the first 64 KiB and the total size. */
export function parseMp3Map(head: Uint8Array, totalBytes: number, etag?: string): Mp3Map | null {
  let start = 0
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    start = 10 + (((head[6] & 127) << 21) | ((head[7] & 127) << 14) | ((head[8] & 127) << 7) | (head[9] & 127))
  }
  for (let at = start; at < Math.min(head.length - 4, start + 16_384); at++) {
    const h = header(head, at)
    if (!h || !header(head, at + h.size)) continue
    const sideInfo = h.version === 3 ? (h.mono ? 17 : 32) : (h.mono ? 9 : 17)
    const tag = at + 4 + sideInfo
    const marker = String.fromCharCode(...head.subarray(tag, tag + 4))
    if (marker === 'Xing' || marker === 'Info') {
      const flags = (head[tag + 4] << 24) | (head[tag + 5] << 16) | (head[tag + 6] << 8) | head[tag + 7]
      let p = tag + 8
      const frames = flags & 1 ? ((head[p] << 24) | (head[p + 1] << 16) | (head[p + 2] << 8) | head[p + 3]) >>> 0 : 0
      if (flags & 1) p += 4
      const bytes = flags & 2 ? ((head[p] << 24) | (head[p + 1] << 16) | (head[p + 2] << 8) | head[p + 3]) >>> 0 : 0
      if (flags & 2) p += 4
      const toc = flags & 4 ? Array.from(head.subarray(p, p + 100)) : undefined
      const durationSec = frames ? frames * h.samples / h.sampleRate : (totalBytes - at) * 8 / h.bitrate
      const audioBytes = bytes || totalBytes - at
      if (marker === 'Xing' && toc && toc.length === 100) {
        return { kind: 'xing', audioStart: at, totalBytes: Math.min(totalBytes, at + audioBytes), fileSize: totalBytes, bitrate: audioBytes * 8 / durationSec, durationSec, toc, etag }
      }
      return { kind: 'cbr', audioStart: at, totalBytes, fileSize: totalBytes, bitrate: h.bitrate, durationSec, etag }
    }
    return { kind: 'cbr', audioStart: at, totalBytes, fileSize: totalBytes, bitrate: h.bitrate, durationSec: (totalBytes - at) * 8 / h.bitrate, etag }
  }
  return null
}

export function byteForTime(map: Mp3Map, t: number): number {
  const clamped = Math.max(0, Math.min(map.durationSec, t))
  if (map.kind === 'xing' && map.toc) {
    const percent = clamped / map.durationSec * 100
    const lo = Math.min(99, Math.floor(percent))
    const a = map.toc[lo]
    const b = lo < 99 ? map.toc[lo + 1] : 256
    const fraction = (a + (b - a) * (percent - lo)) / 256
    return Math.floor(map.audioStart + fraction * (map.totalBytes - map.audioStart))
  }
  return Math.floor(map.audioStart + clamped * map.bitrate / 8)
}

export function timeForByte(map: Mp3Map, byte: number): number {
  if (map.kind === 'xing' && map.toc) {
    const fraction = (byte - map.audioStart) / (map.totalBytes - map.audioStart) * 256
    let k = 0
    while (k < 99 && map.toc[k + 1] <= fraction) k++
    const a = map.toc[k]
    const b = k < 99 ? map.toc[k + 1] : 256
    return Math.max(0, (k + (b > a ? (fraction - a) / (b - a) : 0)) / 100 * map.durationSec)
  }
  return Math.max(0, (byte - map.audioStart) * 8 / map.bitrate)
}

/** Split missing intervals into recognition windows, nearest to the playhead first. */
export function planWindows(missing: CoverageInterval[], playhead: number, segmentSec = SEGMENT_SEC): CoverageInterval[] {
  const windows: CoverageInterval[] = []
  for (const gap of missing) {
    for (let t = gap.start; t < gap.end - 0.5; t += segmentSec) {
      windows.push({ start: t, end: Math.min(gap.end, t + segmentSec) })
    }
  }
  return windows.sort((a, b) => {
    const da = a.end < playhead ? 1e9 + a.start : Math.max(0, a.start - playhead)
    const db = b.end < playhead ? 1e9 + b.start : Math.max(0, b.start - playhead)
    return da - db
  })
}

export async function probeMp3(url: string, fetcher: (url: string, init: RequestInit) => Promise<Response>): Promise<Mp3Map> {
  const response = await fetcher(url, { headers: { Range: 'bytes=0-65535', 'User-Agent': 'DailyListeningPodcastClient/2.0' } })
  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel().catch(() => {})
    throw new AsrError('source_error', true)
  }
  const range = /^bytes \d+-\d+\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  // Never buffer an entire episode when an origin ignores a Range.
  if (response.status !== 206 || !range) {
    await response.body?.cancel().catch(() => {})
    throw new AsrError(response.status === 200 || response.status === 416 ? 'range_unsupported' : 'source_error', response.status !== 200 && response.status !== 416)
  }
  if (type && !/mpeg|mp3|octet-stream|audio\/x-mp3/.test(type)) {
    await response.body?.cancel().catch(() => {})
    throw new AsrError('unsupported_format')
  }
  const contentRange = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
  if (!contentRange || Number(contentRange[1]) > 65535) {
    await response.body?.cancel().catch(() => {})
    throw new AsrError('range_unsupported')
  }
  const head = await readBounded(response, 65536)
  const map = parseMp3Map(head, Number(range[1]), response.headers.get('etag') ?? undefined)
  if (!map) throw new AsrError('unsupported_format')
  if (response.url && response.url !== url) map.url = response.url
  return map
}

/** Bound even a malformed chunked response; the origin may not honor the advertised length. */
async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) throw new AsrError('source_error', true)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) throw new AsrError('range_unsupported')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const out = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

/**
 * Mediabunny only demuxes and remuxes compressed packets. No WebCodecs, PCM decoding,
 * native FFmpeg or full-file buffering. All requests still use the caller's public-URL
 * validator, including redirects; do not substitute unrestricted fetch here.
 */
function openContainer(url: string, fetcher: AudioFetcher, expected?: ContainerMap) {
  let etag = expected?.etag
  let fileSize = expected?.fileSize
  let resolvedUrl = expected?.url
  let requests = 0
  let bytesRead = 0
  let failure: AsrError | undefined
  const fail = (code: AsrError['code'], retryable = false): never => {
    failure = new AsrError(code, retryable)
    throw failure
  }
  const verify = (size?: number, tag?: string) => {
    if ((fileSize !== undefined && size !== undefined && size !== fileSize)
      || (etag && tag && tag !== etag)) fail('source_changed')
    fileSize ??= size
    etag ??= tag
  }
  const input = new Input({
    formats: [MP4, ADTS, MP3],
    source: new UrlSource(url, {
      maxCacheSize: 8 * 1024 * 1024,
      parallelism: 1,
      requestInit: { headers: { 'User-Agent': 'DailyListeningPodcastClient/2.0', 'Accept-Encoding': 'identity' } },
      getRetryDelay: (attempts) => !failure && attempts < 2 ? 0.2 : null,
      handleUnhandledError: () => {},
      fetchFn: async (resource, init) => {
        const requestUrl = typeof resource === 'string' ? resource : resource instanceof URL ? resource.href : resource.url
        const get = async (target: string) => {
          if (++requests > 32) return fail('source_error', true)
          return fetcher(target, init ?? {})
        }
        let response: Response | undefined
        if (resolvedUrl && resolvedUrl !== requestUrl) {
          try {
            response = await get(resolvedUrl)
            if (![200, 206, 416].includes(response.status)) {
              await response.body?.cancel().catch(() => {})
              response = undefined
            }
          } catch (error) {
            if (init?.signal?.aborted || error instanceof AsrError) throw error
          }
          if (!response) resolvedUrl = undefined
        }
        response ??= await get(requestUrl)
        if (response.url && response.url !== requestUrl && [200, 206].includes(response.status)) resolvedUrl = response.url
        const reject = async (code: AsrError['code'], retryable = false): Promise<never> => {
          await response.body?.cancel().catch(() => {})
          return fail(code, retryable)
        }
        if (response.status !== 200 && response.status !== 206 && response.status !== 416) {
          return reject('source_error', true)
        }
        const tag = response.headers.get('etag') ?? undefined
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
        const requested = /^bytes=(\d+)-/i.exec(new Headers(init?.headers).get('range') ?? '')
        const length = Number(response.headers.get('content-length'))
        const unsatisfied = /^bytes \*\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
        const size = range ? Number(range[3]) : unsatisfied ? Number(unsatisfied[1]) : response.status === 200 && length > 0 ? length : undefined
        try {
          verify(size, tag)
          if (response.status === 206 && (!range || Number(range[2]) < Number(range[1]) || Number(range[2]) >= Number(range[3]) || (requested && Number(range[1]) !== Number(requested[1])))) {
            return await reject('range_unsupported')
          }
        } catch (error) {
          await response.body?.cancel().catch(() => {})
          throw error
        }
        if (response.status === 416) return response
        if (response.headers.get('content-encoding') && response.headers.get('content-encoding') !== 'identity') {
          return reject('range_unsupported')
        }
        const mime = (response.headers.get('content-type') ?? '').toLowerCase()
        if (/^text\/|html|svg|javascript|xml/.test(mime)) return reject('unsupported_format')
        if (!response.body) return reject('source_error', true)
        // For origins without Range, a small known file may be read sequentially. Large ones
        // are not silently downloaded afresh for every window on a Worker.
        if (response.status === 200 && size !== undefined && size > MAX_SEQUENTIAL_BYTES) return reject('range_unsupported')
        const reader = response.body.getReader()
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read()
              if (done) { controller.close(); return }
              bytesRead += value.byteLength
              if (bytesRead > MAX_SEQUENTIAL_BYTES) {
                await reader.cancel().catch(() => {})
                failure = new AsrError('range_unsupported')
                controller.error(failure)
                return
              }
              controller.enqueue(value)
            } catch (error) { controller.error(error) }
          },
          cancel: () => reader.cancel().catch(() => {}),
        })
        return new Response(stream, { status: response.status, headers: response.headers })
      },
    }),
  })
  return {
    input,
    identity: () => ({ etag, fileSize, url: resolvedUrl }),
    error: (error: unknown) => failure ?? (error instanceof AsrError ? error :
      new AsrError(/unsupported|format|codec/i.test(String(error)) ? 'unsupported_format' : 'source_error',
        !/unsupported|format|codec/i.test(String(error)))),
  }
}

export async function probeAudio(url: string, fetcher: AudioFetcher): Promise<AudioMap> {
  try { return await probeMp3(url, fetcher) } catch (error) {
    if (!(error instanceof AsrError) || !['unsupported_format', 'range_unsupported'].includes(error.code)) throw error
  }
  const media = openContainer(url, fetcher)
  try {
    const track = await media.input.getPrimaryAudioTrack()
    const codec = await track?.getCodec()
    if (!track || (codec !== 'aac' && codec !== 'mp3')) throw new AsrError('unsupported_format')
    const durationSec = await track.computeDuration()
    if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_MEDIA_SECONDS) throw new AsrError('unsupported_format')
    return { kind: 'container', codec, durationSec, ...media.identity() }
  } catch (error) { throw media.error(error) } finally { media.input.dispose() }
}

async function containerClip(url: string, map: ContainerMap, from: number, to: number, fetcher: AudioFetcher) {
  const media = openContainer(url, fetcher, map)
  try {
    const track = await media.input.getPrimaryAudioTrack()
    if (!track || await track.getCodec() !== map.codec) throw new AsrError('source_changed')
    const config = await track.getDecoderConfig()
    const sink = new EncodedPacketSink(track)
    const first = await sink.getPacket(from) ?? await sink.getFirstPacket()
    if (!first || first.timestamp >= to) throw new AsrError('empty')
    const target = new BufferTarget()
    const output = new Output({
      format: map.codec === 'aac' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new Mp3OutputFormat(),
      target,
    })
    const source = new EncodedAudioPacketSource(map.codec)
    output.addAudioTrack(source)
    await output.start()
    const start = first.timestamp
    let count = 0, end = start, length = 0
    for await (const packet of sink.packets(first)) {
      if (packet.timestamp >= to) break
      length += packet.data.byteLength
      if (length > MAX_CLIP_BYTES) throw new AsrError('unsupported_format')
      await source.add(packet.clone({ timestamp: packet.timestamp - start }), count++ === 0 && config ? { decoderConfig: config } : undefined)
      end = packet.timestamp + packet.duration
    }
    if (!count || end <= start) throw new AsrError('empty')
    if (end < to - 1.5) throw new AsrError('source_error', true)
    await output.finalize()
    if (!target.buffer || target.buffer.byteLength > MAX_CLIP_BYTES) throw new AsrError('unsupported_format')
    return { clip: new Uint8Array(target.buffer), clipStart: start, seconds: end - start, resolvedUrl: media.identity().url }
  } catch (error) { throw media.error(error) } finally { media.input.dispose() }
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/**
 * Recognize one window. Returned cue times are absolute media seconds.
 * The window is read with a small byte pad and cut on whole frames.
 */
export async function recognizeWindow(
  url: string,
  map: AudioMap,
  window: CoverageInterval,
  ai: AiBinding,
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
): Promise<{ cues: RawCue[]; start: number; end: number; audioSec: number; resolvedUrl?: string }> {
  const from = Math.max(0, window.start - (window.start > 0 ? OVERLAP_SEC : 0))
  const to = Math.min(map.durationSec, window.end + OVERLAP_SEC)
  let clip: Uint8Array, clipStart: number, seconds: number, resolvedUrl: string | undefined
  if (map.kind === 'container') {
    ({ clip, clipStart, seconds, resolvedUrl } = await containerClip(url, map, from, to, fetcher))
  } else {
    const b0 = Math.max(map.audioStart, byteForTime(map, from) - 2_048)
    const b1 = Math.min(map.totalBytes - 1, byteForTime(map, to) + 2_048)
    const init = { headers: { Range: `bytes=${b0}-${b1}`, 'User-Agent': 'DailyListeningPodcastClient/2.0' } }
    let response = await fetcher(map.url ?? url, init)
    if (map.url && response.status !== 206) {
      // Signed CDN URLs expire: go through the publisher's redirect chain again.
      await response.body?.cancel().catch(() => {})
      response = await fetcher(url, init)
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => {})
      throw new AsrError('source_error', true)
    }
    const etag = response.headers.get('etag') ?? undefined
    const range = /^bytes (\d+)-\d+\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
    if (response.status !== 206 || !range || Number(range[1]) !== b0) {
      await response.body?.cancel().catch(() => {})
      throw new AsrError('range_unsupported')
    }
    // A different file size or ETag means a different media version: never mix timelines.
    if (Number(range[2]) !== map.fileSize || (map.etag && etag && etag !== map.etag)) {
      await response.body?.cancel().catch(() => {})
      throw new AsrError('source_changed')
    }
    const bytes = await readBounded(response, MAX_CLIP_BYTES)
    const frames = completeMp3Frames(bytes)
    if (!frames) throw new AsrError('unsupported_format')
    clipStart = timeForByte(map, b0 + frames.start)
    clip = bytes.subarray(frames.start, frames.end)
    seconds = frames.seconds
  }
  let result: { text?: string; segments?: Array<{ start?: number; end?: number; text?: string }> }
  try {
    result = await ai.run(WHISPER_MODEL, { audio: base64(clip), task: 'transcribe', vad_filter: true }) as typeof result
  } catch (error) {
    const message = String((error as Error)?.message ?? '')
    if (/3036|neurons|daily/i.test(message)) throw new AsrError('quota')
    if (/3040|429|capacity/i.test(message)) throw new AsrError('rate_limit', true)
    throw new AsrError('model_error', true)
  }
  const cues: RawCue[] = []
  for (const s of result.segments ?? []) {
    const text = (s.text ?? '').trim()
    if (!text || typeof s.start !== 'number' || typeof s.end !== 'number' || s.end <= s.start) continue
    const start = Math.max(0, clipStart + s.start)
    const end = clipStart + Math.min(s.end, seconds)
    // Keep only text whose midpoint is inside the requested window (overlap is for context).
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const mid = (start + end) / 2
    if (mid < window.start || mid > window.end) continue
    cues.push({ start, end, text })
  }
  return { cues, start: window.start, end: window.end, audioSec: seconds, resolvedUrl }
}
