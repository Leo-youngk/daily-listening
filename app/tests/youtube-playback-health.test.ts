import { expect, it } from 'vitest'
import { canStartYoutubePlayback, YoutubePlaybackHealth, YOUTUBE_STALL_MS, youtubeHealthMessage } from '../src/lib/youtube-playback-health'

it('requires more than half of the player in the visible foreground before starting', () => {
  expect(canStartYoutubePlayback(false, 1)).toBe(false)
  expect(canStartYoutubePlayback(true, 0)).toBe(false)
  expect(canStartYoutubePlayback(true, 0.5)).toBe(false)
  expect(canStartYoutubePlayback(true, 0.5001)).toBe(true)
  expect(canStartYoutubePlayback(true, Number.NaN)).toBe(false)
})
it('waiting for readiness without an intent does not time out as media stall', () => {
  const m = new YoutubePlaybackHealth()
  expect(m.poll(YOUTUBE_STALL_MS * 3, 0, true)).toBeNull()
})
it('a requested but unstarted/cued player produces explicit native-play guidance', () => {
  const m = new YoutubePlaybackHealth()
  m.intent(0, 0)
  m.observe(5, 1_000, 0)
  expect(m.poll(YOUTUBE_STALL_MS - 1, 0, true)).toBeNull()
  expect(m.poll(YOUTUBE_STALL_MS, 0, true)).toBe('not-started')
})
it('buffering with no media-clock progression times out without inventing a network error', () => {
  const m = new YoutubePlaybackHealth()
  m.intent(0, 0)
  m.observe(3, 1_000, 0)
  expect(m.poll(YOUTUBE_STALL_MS, 0, true)).toBe('stalled')
  expect(youtubeHealthMessage('stalled')).not.toMatch(/403|禁止|网络错误/)
})
it('PLAYING alone is not success; actual progress clears the warning', () => {
  const m = new YoutubePlaybackHealth()
  m.intent(0, 0)
  m.observe(1, 1000, 0)
  expect(m.poll(YOUTUBE_STALL_MS, 0, true)).toBe('stalled')
  expect(m.poll(YOUTUBE_STALL_MS + 1000, 1, true)).toBeNull()
  expect(m.poll(YOUTUBE_STALL_MS * 2 + 1000, 1, true)).toBe('stalled')
})
it('normal progress, even after repeated buffering/playing state transitions, stays healthy', () => {
  const m = new YoutubePlaybackHealth()
  m.intent(0, 0)
  for (let i = 1; i <= 40; i++) {
    m.observe(i % 2 ? 1 : 3, i * 1000, i)
    expect(m.poll(i * 1000, i, true)).toBeNull()
  }
})
it('the native iframe can start a real attempt without a custom play button', () => {
  const m = new YoutubePlaybackHealth()
  m.observe(3, 2000, 0)
  expect(m.poll(2000 + YOUTUBE_STALL_MS, 0, true)).toBe('stalled')
})
it('pause, end, hidden, seek and retries do not carry an old timeout', () => {
  const m = new YoutubePlaybackHealth()
  m.intent(0, 0)
  m.observe(3, 1000, 0)
  expect(m.poll(YOUTUBE_STALL_MS, 0, true)).toBe('stalled')
  m.seek(YOUTUBE_STALL_MS + 1000, 12)
  expect(m.poll(YOUTUBE_STALL_MS + 1001, 12, true)).toBeNull()
  m.observe(2, YOUTUBE_STALL_MS + 1500, 12)
  expect(m.poll(YOUTUBE_STALL_MS * 4, 12, true)).toBeNull()
  m.intent(YOUTUBE_STALL_MS * 5, 12)
  m.observe(3, YOUTUBE_STALL_MS * 5 + 1, 12)
  expect(m.poll(YOUTUBE_STALL_MS * 8, 12, false)).toBeNull()
  expect(m.poll(YOUTUBE_STALL_MS * 9, 12, true)).toBeNull()
  m.intent(YOUTUBE_STALL_MS * 10, 12)
  expect(m.poll(YOUTUBE_STALL_MS * 10 + 1, 12, true)).toBeNull()
  m.observe(0, YOUTUBE_STALL_MS * 10 + 2, 12)
  expect(m.poll(YOUTUBE_STALL_MS * 14, 12, true)).toBeNull()
})
