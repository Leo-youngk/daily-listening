/**
 * Wire protocol shared by the PWA and the background content engine
 * (app/engine). Only plain data: no secrets, no provider credentials.
 */

/** Caption pipeline state. "Temporarily inaccessible" is never reported as "no captions". */
export type CaptionStatus =
  | 'discovering'
  | 'complete'
  | 'partial'
  | 'unaligned'
  | 'unavailable'
  | 'no_captions'
  | 'rate_limited'
  | 'retrying'
  | 'asr_processing'
  | 'failed'

export type TranslationStatus =
  | 'waiting'
  | 'running'
  | 'complete'
  | 'rate_limited'
  | 'paused'
  | 'failed'

export type CueSource = 'yt-manual' | 'yt-auto' | 'publisher' | 'rss' | 'asr'

export interface EngineCue {
  /** Stable across revisions while start time and text are unchanged. */
  id: string
  /** Seconds, two decimals. Matches the app's Sentence.start/end. */
  start: number
  end: number
  en: string
  /** True when this cue begins a new speaker turn (">>" / "- " markers). */
  turn?: boolean
  src: CueSource
}

export interface CoverageInterval {
  start: number
  end: number
}

export interface EngineCoverage {
  durationSec: number | null
  /** Ranges known to be transcribed (including verified silence inside a full track). */
  covered: CoverageInterval[]
  /** Ranges that still need text. Empty only when complete. */
  missing: CoverageInterval[]
  /** 0..1 of media duration. */
  ratio: number
}

export interface EngineProgress {
  captions: CaptionStatus
  captionDetail?: string
  translation: TranslationStatus
  translated: number
  total: number
  /** Whole-episode completion. Partial captions can never make this 1. */
  episodeRatio: number
  /** Present while a provider limit is being respected. */
  retryAt?: number
}

export interface EngineTranslation {
  id: string
  zh: string
}

export interface EngineState {
  episodeId: string
  kind: 'youtube' | 'podcast'
  title: string
  durationSec: number
  revision: string | null
  cueCount: number
  coverage: EngineCoverage | null
  timed: boolean
  source: string | null
  progress: EngineProgress
  /** Translation log cursor. Pass it back as `since` for the next delta. */
  seq: number
  translations: EngineTranslation[]
  /** Included only when the caller's revision differs from the current one. */
  cues?: EngineCue[]
  updatedAt: number
}

export interface CreateEpisodeRequest {
  kind: 'youtube' | 'podcast'
  videoId?: string
  audioUrl?: string
  feedUrl?: string
  transcriptUrl?: string
  title?: string
  author?: string
  durationSec?: number
  /** Playback position (seconds) when the import happened, used for priority. */
  position?: number
}

export const ENGINE_DEVICE_HEADER = 'X-DTL-Device'

/** Episode identity, identical on client and engine. */
export function youtubeEpisodeId(videoId: string): string {
  return `yt_${videoId}`
}

/** Same dual FNV-1a as the client translation store, so hashes line up. */
export function fnvHash(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code + ((i + 1) * 31)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function podcastEpisodeId(audioUrl: string): string {
  return `pod_${fnvHash(audioUrl.trim())}`
}

export function isEngineEpisodeId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:yt_[A-Za-z0-9_-]{11}|pod_[0-9a-f]{16})$/.test(value)
}
