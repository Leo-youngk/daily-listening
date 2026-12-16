export const MAX_TRANSCRIPTION_AUDIO_BYTES = 14 * 1024 * 1024
export const TRANSCRIPTION_AUDIO_LIMIT_MESSAGE = '单次 AI 听译最多支持 14 MB，请选择较短的音频。'

export function base64AudioPayload(data: string): string {
  return data.replace(/^data:[^,]*;base64,/i, '')
}

export function audioMimeType(value: unknown): string {
  return typeof value === 'string' && /^(audio\/[\w.+-]+|video\/mp4|application\/ogg)$/i.test(value)
    ? value
    : 'audio/mpeg'
}

export function base64AudioTooLarge(payload: string): boolean {
  return payload.length > Math.ceil(MAX_TRANSCRIPTION_AUDIO_BYTES / 3) * 4
}

/** Absolute byte and presentation-time cursor for the same remote MP3 variant. */
export interface RemoteAsrCursor {
  byteOffset: number
  timeOffset: number
  sourceSize?: number
  etag?: string
  /** Last healthy request duration; reuse smaller chunks after a model timeout. */
  targetSeconds?: number
}
