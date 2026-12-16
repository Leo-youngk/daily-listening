/**
 * Format-safe local audio segmentation & transcript overlap merging for long podcasts.
 * - Uses browser AudioContext.decodeAudioData to decode MP3/M4A/AAC/OGG/WAV cleanly,
 *   downsamples to 16 kHz mono 16-bit PCM WAV (~32 KB/s, so a 4.5-minute chunk is ~8.6 MB,
 *   safely below the 14 MiB Worker limit).
 * - Preserves global time offsets and deduplicates overlapping sentences at chunk boundaries.
 */
import type { Sentence } from './types'

export interface AudioSegmentChunk {
  index: number
  total: number
  startSec: number
  endSec: number
  blob: Blob
  mimeType: 'audio/wav'
}

const TARGET_SAMPLE_RATE = 16_000
/** 270s at 16kHz mono 16-bit PCM ≈ 8.64 MB, safely under Cloudflare 14 MiB limit with base64 overhead. */
export const DEFAULT_SEGMENT_SEC = 270
export const DEFAULT_OVERLAP_SEC = 3

/** Encode mono Float32 PCM samples at 16 kHz into a standard RIFF WAV ArrayBuffer. */
export function encodeMonoWav16k(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): ArrayBuffer {
  const numSamples = samples.length
  const dataBytes = numSamples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i))
  }

  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true) // PCM header size
  view.setUint16(20, 1, true)  // PCM format
  view.setUint16(22, 1, true)  // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true)  // block align
  view.setUint16(34, 16, true) // bits per sample
  writeStr(36, 'data')
  view.setUint32(40, dataBytes, true)

  let offset = 44
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
    offset += 2
  }
  return buffer
}

function downsampleToMono16k(audioBuffer: AudioBuffer): Float32Array {
  const channels = audioBuffer.numberOfChannels
  const srcRate = audioBuffer.sampleRate
  const srcLength = audioBuffer.length
  const ratio = srcRate / TARGET_SAMPLE_RATE
  const outLength = Math.max(1, Math.floor(srcLength / ratio))
  const out = new Float32Array(outLength)

  const channelData: Float32Array[] = []
  for (let c = 0; c < channels; c++) channelData.push(audioBuffer.getChannelData(c))

  for (let i = 0; i < outLength; i++) {
    const srcStart = Math.floor(i * ratio)
    const srcEnd = Math.min(srcLength, Math.max(srcStart + 1, Math.floor((i + 1) * ratio)))
    let sum = 0
    let count = 0
    for (let s = srcStart; s < srcEnd; s++) {
      let sample = 0
      for (let c = 0; c < channels; c++) sample += channelData[c][s]
      sum += sample / channels
      count++
    }
    out[i] = count > 0 ? sum / count : 0
  }
  return out
}

/**
 * Decode any browser-supported local audio blob into format-safe 16 kHz mono WAV chunks.
 * Returns null if Web Audio decoding is unavailable (e.g. non-browser test runtime).
 */
export async function segmentAudioBlob(
  blob: Blob,
  options: {
    segmentSec?: number
    overlapSec?: number
    resumeFromSec?: number
  } = {},
): Promise<{ chunks: AudioSegmentChunk[]; totalDurationSec: number } | null> {
  const AudioCtx = (globalThis as unknown as {
    AudioContext?: typeof AudioContext
    webkitAudioContext?: typeof AudioContext
  }).AudioContext || (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) return null

  const segmentSec = Math.max(30, options.segmentSec ?? DEFAULT_SEGMENT_SEC)
  const overlapSec = Math.max(0, Math.min(10, options.overlapSec ?? DEFAULT_OVERLAP_SEC))
  const resumeFromSec = Math.max(0, options.resumeFromSec ?? 0)

  const ctx = new AudioCtx()
  try {
    const raw = await blob.arrayBuffer()
    const decoded = await ctx.decodeAudioData(raw.slice(0))
    const totalDurationSec = decoded.duration
    const mono16k = downsampleToMono16k(decoded)

    const windows: Array<{ startSec: number; endSec: number }> = []
    let cursor = Math.max(0, resumeFromSec > overlapSec ? resumeFromSec - overlapSec : 0)
    while (cursor < totalDurationSec - 0.5) {
      const endSec = Math.min(totalDurationSec, cursor + segmentSec)
      windows.push({ startSec: Number(cursor.toFixed(2)), endSec: Number(endSec.toFixed(2)) })
      if (endSec >= totalDurationSec - 0.5) break
      cursor = Math.max(cursor + 10, endSec - overlapSec)
    }

    const chunks: AudioSegmentChunk[] = windows.map((win, index) => {
      const startSample = Math.max(0, Math.floor(win.startSec * TARGET_SAMPLE_RATE))
      const endSample = Math.min(mono16k.length, Math.ceil(win.endSec * TARGET_SAMPLE_RATE))
      const wavBuffer = encodeMonoWav16k(mono16k.subarray(startSample, endSample), TARGET_SAMPLE_RATE)
      return {
        index,
        total: windows.length,
        startSec: win.startSec,
        endSec: win.endSec,
        blob: new Blob([wavBuffer], { type: 'audio/wav' }),
        mimeType: 'audio/wav',
      }
    })

    return { chunks, totalDurationSec }
  } catch {
    return null
  } finally {
    await ctx.close().catch(() => {})
  }
}

function normalizeForOverlap(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
}

function textOverlapSimilarity(a: string, b: string): number {
  const na = normalizeForOverlap(a)
  const nb = normalizeForOverlap(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.includes(nb) || nb.includes(na)) return 0.9
  const wordsA = new Set(na.split(' '))
  const wordsB = new Set(nb.split(' '))
  let shared = 0
  for (const w of wordsA) if (wordsB.has(w)) shared++
  return shared / Math.max(wordsA.size, wordsB.size)
}

/**
 * Merge newly transcribed sentences into existing sentences, removing boundary overlap
 * duplicates and keeping sentence indices (`i`) monotonically sequential.
 */
export function mergeTranscriptSegments(
  existing: ReadonlyArray<Sentence>,
  incoming: ReadonlyArray<Sentence>,
  overlapWindowSec = 5,
): Sentence[] {
  if (!existing.length) {
    return incoming.map((s, idx) => ({ ...s, i: idx }))
  }
  const merged = existing.map(s => ({ ...s }))
  const tailWindow = merged.slice(-8)
  const lastEnd = merged[merged.length - 1]?.end ?? 0

  for (const next of incoming) {
    const cleanEn = next.en.trim()
    if (!cleanEn) continue

    const isOverlapDuplicate = tailWindow.some(prev => {
      const timeNear = (prev.end === 0 && next.start === 0)
        || (next.start <= lastEnd + overlapWindowSec && Math.abs(prev.start - next.start) <= overlapWindowSec)
      if (!timeNear) return false
      return textOverlapSimilarity(prev.en, cleanEn) >= 0.72
    })
    if (isOverlapDuplicate) continue

    merged.push({ ...next, en: cleanEn })
  }

  return merged.map((s, idx) => ({ ...s, i: idx }))
}
