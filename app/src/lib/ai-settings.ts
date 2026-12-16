import { AI_PROFILE_HEADER, parseAiProfile } from '../../shared/ai-profile'
import type { AiProfile } from '../../shared/ai-profile'

export const AI_PROFILE_STORAGE = 'dtl.ai-profile.v1'
export const AI_PROFILE_CHANGE = 'dtl-ai-profile-change'

export function loadAiProfile(): AiProfile {
  try { return parseAiProfile(localStorage.getItem(AI_PROFILE_STORAGE)) ?? 'default' }
  catch { return 'default' }
}

export function saveAiProfile(value: AiProfile): boolean {
  if (!parseAiProfile(value)) return false
  try {
    localStorage.setItem(AI_PROFILE_STORAGE, value)
    window.dispatchEvent(new Event(AI_PROFILE_CHANGE))
    return true
  } catch {
    return false
  }
}

export function aiRequestHeaders(
  profile: AiProfile = loadAiProfile(),
  extra?: Record<string, string>,
): Record<string, string> {
  return { 'Content-Type': 'application/json', ...extra, [AI_PROFILE_HEADER]: profile }
}

export function aiProfileLabel(profile: AiProfile): string {
  if (profile === 'default') return '默认'
  if (profile === 'legacy') return '原有配置'
  return profile.slice(5)
}
