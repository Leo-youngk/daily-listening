/** A media clock must actually advance; metadata/canplay is not proof of playback. */
export const PODCAST_STALL_MS = 18_000

export class PodcastPlaybackHealth {
  active = false
  private retried = false
  private lastAdvance = 0
  private time = 0

  reset() { this.active = false; this.retried = false }
  cancel() { this.active = false }
  start(now: number, time: number) {
    this.active = true
    this.seek(now, time)
  }
  seek(now: number, time: number) {
    this.lastAdvance = now
    this.time = Number.isFinite(time) ? time : 0
  }
  observe(now: number, time: number) {
    if (this.active && Number.isFinite(time) && Math.abs(time - this.time) >= 0.05) this.seek(now, time)
  }
  failed(): 'retry' | 'failed' | null {
    if (!this.active) return null
    this.active = false
    if (this.retried) return 'failed'
    this.retried = true
    return 'retry'
  }
  poll(now: number, time: number) {
    this.observe(now, time)
    return this.active && now - this.lastAdvance >= PODCAST_STALL_MS ? this.failed() : null
  }
}

export function isPodcastAudioProxy(source: string, origin: string) {
  try {
    const url = new URL(source, origin)
    return url.origin === origin && url.pathname === '/api/podcasts/audio-proxy'
  } catch { return false }
}

export function freshPodcastAudioUrl(source: string, origin: string, nonce: number) {
  const url = new URL(source, origin)
  if (!isPodcastAudioProxy(source, origin)) return source
  url.searchParams.set('fresh', '1')
  url.searchParams.set('r', String(nonce))
  return url.pathname + url.search
}

/** A direct alternative is only the original, public-looking HTTPS enclosure selected by the user.
 * Never redirect media playback to credentials, literal IPs, local names or arbitrary ports.
 * The engine still validates all server-side requests and redirects independently.
 */
export function directPodcastAudioUrl(source: string, origin: string): string | null {
  if (!isPodcastAudioProxy(source, origin)) return null
  try {
    const raw = new URL(source, origin).searchParams.get('url')
    if (!raw) return null
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !/^[a-z0-9.-]+$/i.test(host) || !host.includes('.') || /^[0-9.]+$/.test(host)
      || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|onion)$/.test(host)) return null
    return url.href
  } catch { return null }
}
