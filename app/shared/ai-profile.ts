/** Only non-secret, validated profile identifiers are sent to the app API or saved. */
export const AI_PROFILE_HEADER = 'X-DTL-AI-Profile'
export const OFFICIAL_LING_BASE = 'https://api.ant-ling.com/v1'
export const DEFAULT_AI_MODEL = 'Ling-3.2-air'
export const DEFAULT_OFFICIAL_MODELS = [
  DEFAULT_AI_MODEL, 'Ling-3.2-flash', 'Ling-3.1-flash', 'Ling-3.0-flash-VL', 'Ling-3.0-flash', 'Ling-3.0-tiny',
] as const
export type AiProfile = 'default' | 'legacy' | `ling:${string}`

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/.test(value)
}

export function parseAiProfile(value: unknown): AiProfile | null {
  if (value === 'default' || value === 'legacy') return value
  if (typeof value === 'string' && value.startsWith('ling:') && isModelId(value.slice(5))) {
    return value as AiProfile
  }
  return null
}

export interface AiProfileStatus {
  officialAvailable: boolean
  legacyTranslationModel: string
  models: string[]
}
