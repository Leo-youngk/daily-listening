/** The IFrame API's state is authoritative; readiness alone is not playback. */
export const YOUTUBE_STALL_MS = 18_000
export type YoutubeHealthIssue = 'not-started' | 'stalled' | 'autoplay-blocked' | 'visibility'

export class YoutubePlaybackHealth {
  active = false
  state = -1
  private time = 0
  private lastAdvance = 0

  intent(now: number, time: number) {
    if (!this.active && (this.state === 0 || this.state === 2)) this.state = -1
    this.active = true
    this.time = time
    this.lastAdvance = now
  }

  observe(state: number, now: number, time: number) {
    this.state = state
    if (state === 0 || state === 2) {
      this.cancel()
    } else if ((state === 1 || state === 3) && !this.active) {
      // Native iframe play button also supplies real playback intent.
      this.intent(now, time)
    }
  }

  seek(now: number, time: number) {
    // Explicit seeks are not evidence of playback; allow the new location to buffer.
    this.time = time
    this.lastAdvance = now
  }

  cancel() {
    this.active = false
  }

  poll(now: number, time: number, foreground: boolean): 'not-started' | 'stalled' | null {
    if (!foreground) this.cancel()
    if (!this.active) return null
    // Do not classify an OFFLINE/403/specific network error from frame timing:
    // this is only a measured absence of media-clock advancement.
    if (Number.isFinite(time) && Math.abs(time - this.time) >= 0.05) {
      this.time = time
      this.lastAdvance = now
    }
    if (now - this.lastAdvance < YOUTUBE_STALL_MS) return null
    return this.state === -1 || this.state === 5 ? 'not-started' : 'stalled'
  }

  elapsedWithoutProgress(now: number) {
    return this.active ? Math.max(0, now - this.lastAdvance) : 0
  }
}

/** YouTube requires more than half the visible player before automatic playback. */
export function canStartYoutubePlayback(foreground: boolean, visibleFraction: number) {
  return foreground && Number.isFinite(visibleFraction) && visibleFraction > 0.5
}

export function youtubeHealthMessage(issue: YoutubeHealthIssue) {
  if (issue === 'not-started') return '播放器已连接，但尚未开始播放。请直接点按视频中的播放键。'
  if (issue === 'stalled') return '视频已连接，但媒体连续缓冲或没有推进。请尝试重新加载，或在同一网络打开 YouTube 原视频检查。'
  if (issue === 'autoplay-blocked') return '浏览器阻止了自动播放，请直接点按视频中的播放按钮。'
  return '播放器当前未充分显示，请返回视频并点按播放。'
}
