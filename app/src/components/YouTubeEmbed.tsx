import { useEffect, useId, useRef, useState } from 'react'
import type { YoutubeBridge } from '../store/PlayerContext'

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          events?: {
            onReady?: (e: { target: YTPlayerInstance }) => void
            onStateChange?: (e: { data: number; target: YTPlayerInstance }) => void
            onAutoplayBlocked?: () => void
            onError?: (e: { data: number }) => void
          }
        },
      ) => YTPlayerInstance
      PlayerState?: {
        ENDED: number
        PLAYING: number
        PAUSED: number
        BUFFERING: number
      }
    }
    onYouTubeIframeAPIReady?: () => void
  }
}

interface YTPlayerInstance {
  playVideo: () => void
  pauseVideo: () => void
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void
  setPlaybackRate: (rate: number) => void
  getPlayerState: () => number
  getCurrentTime: () => number
  getDuration: () => number
  loadVideoById: (videoId: string, startSeconds?: number) => void
  destroy: () => void
}

const YT_API_SCRIPT_SRC = 'https://www.youtube.com/iframe_api'
// A slow script must not strand a usable native player. Give the sync bridge
// a longer hard deadline than the non-blocking help message below.
const YT_SCRIPT_TIMEOUT_MS = 45_000
const YT_READY_TIMEOUT_MS = 15_000
const YT_BUFFERING_HELP = '视频仍在缓冲，可以继续等待或重试播放。'

let ytApiPromise: Promise<NonNullable<Window['YT']>> | null = null

/** Clear any failed/stale global YouTube API promise so subsequent retries always work cleanly. */
export function resetYoutubeIframeApiLoader() {
  ytApiPromise = null
}

export function loadYoutubeIframeApi(timeoutMs = YT_SCRIPT_TIMEOUT_MS): Promise<NonNullable<Window['YT']>> {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'))
  if (window.YT?.Player) return Promise.resolve(window.YT)
  if (ytApiPromise) return ytApiPromise

  const pending = new Promise<NonNullable<Window['YT']>>((resolve, reject) => {
    let settled = false
    const prevReady = window.onYouTubeIframeAPIReady

    const fail = (message: string, removeScript = false) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      if (ytApiPromise === pending) ytApiPromise = null
      if (removeScript) {
        document.querySelector<HTMLScriptElement>(`script[src="${YT_API_SCRIPT_SRC}"]`)?.remove()
      }
      reject(new Error(message))
    }

    const succeed = (yt: NonNullable<Window['YT']>) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve(yt)
    }

    const timer = window.setTimeout(() => {
      fail('YouTube 播放器加载超时，请检查网络后重试', true)
    }, timeoutMs)

    window.onYouTubeIframeAPIReady = () => {
      try { prevReady?.() } catch { /* ignore */ }
      if (window.YT?.Player) succeed(window.YT)
      else fail('YouTube 播放器初始化失败，请重试', true)
    }

    const existing = document.querySelector<HTMLScriptElement>(`script[src="${YT_API_SCRIPT_SRC}"]`)
    if (existing) {
      if (window.YT?.Player) {
        succeed(window.YT)
        return
      }
      // Replace stale/failed script tag on retry
      existing.remove()
    }

    const script = document.createElement('script')
    script.src = YT_API_SCRIPT_SRC
    script.async = true
    script.onerror = () => fail('无法加载 YouTube 播放器脚本，请检查网络后重试', true)
    document.head.appendChild(script)
  })

  ytApiPromise = pending
  return pending
}

function playbackMessage(code: number) {
  switch (code) {
    case 2: return 'YouTube 视频链接无效。'
    case 5: return '浏览器无法播放这个视频，请在 YouTube 打开。'
    case 100: return '视频不可用，可能已删除或设为私密。'
    case 101:
    case 150: return 'YouTube 暂不允许内嵌播放，请查看视频框内的提示。'
    case 153: return 'YouTube 未能验证网页来源，请在 YouTube 打开。'
    default: return '视频暂时无法播放，请查看 YouTube 的提示。'
  }
}

export function youtubeWatchUrl(videoId: string, time: number) {
  const params = new URLSearchParams({ v: videoId })
  if (Number.isFinite(time) && time >= 1) params.set('t', Math.floor(time) + 's')
  return 'https://www.youtube.com/watch?' + params
}

/**
 * YouTube IFrame 同步播放桥接组件：
 * - playsinline=1 适配 iPhone 竖屏内联播放，不强制全屏，不规避平台播放限制
 * - 失败后清除全局 Promise 污染并支持超时与重试
 */
export default function YouTubeEmbed({
  videoId,
  initialRate,
  position,
  onRegister,
  onStateChange,
}: {
  videoId: string
  initialRate: number
  position: number
  onRegister: (bridge: YoutubeBridge | null) => void
  onStateChange: (state: {
    videoId?: string
    playing?: boolean
    buffering?: boolean
    time?: number
    duration?: number
    ended?: boolean
    error?: string | null
  }) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const id = useId().replace(/:/g, '')
  const [attempt, setAttempt] = useState(0)
  const [embedError, setEmbedError] = useState<string | null>(null)
  const registerRef = useRef(onRegister)
  const stateRef = useRef(onStateChange)
  const rateRef = useRef(initialRate)
  registerRef.current = onRegister
  stateRef.current = onStateChange
  rateRef.current = initialRate

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    let ready = false
    let failed = false
    let player: YTPlayerInstance | undefined
    let pollTimer: number | undefined
    let readyTimer: number | undefined
    let bufferTimer: number | undefined
    setEmbedError(null)

    // YouTube can stay in BUFFERING indefinitely without emitting onError.
    // Never interrupt a slow stream or silently start another request.
    const watchBuffer = () => {
      if (bufferTimer !== undefined || failed || disposed) return
      bufferTimer = window.setTimeout(() => {
        if (!disposed && !failed) setEmbedError(current => current ?? YT_BUFFERING_HELP)
      }, YT_READY_TIMEOUT_MS)
    }
    const stopWatchingBuffer = () => {
      if (bufferTimer === undefined) return
      window.clearTimeout(bufferTimer)
      bufferTimer = undefined
      setEmbedError(current => current === YT_BUFFERING_HELP ? null : current)
    }

    // An embed error is not an episode import error. Keep the native controls
    // visible and the transcript usable, and retry only this player.
    const fail = (message: string) => {
      failed = true
      stopWatchingBuffer()
      window.clearTimeout(readyTimer)
      setEmbedError(message)
      stateRef.current({ videoId, playing: false, buffering: false })
    }

    // onReady has no state payload. A native play/pause before the API loads
    // need not produce another event, so use the same path for both snapshots.
    const reportState = (code: number | undefined, time: number, duration: number) => {
      if (disposed || (failed && code !== 1)) return
      if (code === 3) watchBuffer()
      else if (code !== -1) stopWatchingBuffer()
      if (code === 1) {
        failed = false
        setEmbedError(null)
      }
      stateRef.current({
        videoId, playing: code === 1, buffering: code === 3,
        time: code === 0 ? duration || time : time, duration,
        ended: code === 0,
      })
    }

    // Mount the official player independently of the optional synchronization
    // script. Use the actual origin (Pages previews and custom domains differ).
    void Promise.resolve()
      .then(async () => {
        if (disposed) return
        const frame = document.createElement('iframe')
        frame.id = `yt-player-${id}-${attempt}`
        frame.title = 'YouTube 视频播放器'
        frame.referrerPolicy = 'strict-origin-when-cross-origin'
        frame.allow = 'autoplay; encrypted-media; picture-in-picture'
        frame.allowFullscreen = true
        const params = new URLSearchParams({
          enablejsapi: '1', origin: window.location.origin, playsinline: '1', rel: '0',
        })
        frame.src = 'https://www.youtube.com/embed/' + encodeURIComponent(videoId) + '?' + params
        host.replaceChildren(frame)

        readyTimer = window.setTimeout(() => {
          if (!disposed && !ready) setEmbedError('同步控件加载较慢，可直接点视频播放。')
        }, YT_READY_TIMEOUT_MS)
        const YT = await loadYoutubeIframeApi()
        if (disposed) return

        player = new YT.Player(frame, {
          events: {
            onReady: event => {
              if (disposed) return
              ready = true
              window.clearTimeout(readyTimer)
              if (!failed) setEmbedError(null)
              const target = event.target
              try {
                target.setPlaybackRate(rateRef.current)
              } catch {
                // ignore unsupported rate
              }
              let code: number | undefined
              let canResume = false
              try {
                code = target.getPlayerState()
                // Only an untouched UNSTARTED or CUED player may restore a bookmark.
                canResume = (code === -1 || code === 5) && target.getCurrentTime() === 0
              } catch { /* Never overwrite native playback if state is unavailable. */ }
              const bridge: YoutubeBridge = {
                videoId,
                canResume,
                play: () => {
                  if (disposed) return
                  watchBuffer()
                  try { target.playVideo() } catch { fail('视频未能启动，请直接点视频内的播放键。') }
                },
                pause: () => { try { target.pauseVideo() } catch { /* ignore */ } },
                seekTo: t => { try { target.seekTo(Math.max(0, t), true) } catch { /* ignore */ } },
                setRate: r => { try { target.setPlaybackRate(r) } catch { /* ignore */ } },
                getTime: () => {
                  try { return Number(target.getCurrentTime?.()) || 0 } catch { return 0 }
                },
                getDuration: () => {
                  try { return Number(target.getDuration?.()) || 0 } catch { return 0 }
                },
              }
              registerRef.current(bridge)
              reportState(code, bridge.getTime(), bridge.getDuration())
            },
            onStateChange: event => {
              // The ready snapshot owns initialization, including an early CUED event.
              if (disposed || !ready) return
              const target = event.target
              reportState(event.data, Number(target.getCurrentTime?.()) || 0, Number(target.getDuration?.()) || 0)
            },
            onAutoplayBlocked: () => {
              if (!disposed && !failed) {
                stopWatchingBuffer()
                setEmbedError('浏览器未允许自动播放，请直接点视频内的播放键。')
                stateRef.current({ videoId, playing: false, buffering: false })
              }
            },
            onError: event => {
              if (!disposed) fail(playbackMessage(event.data))
            },
          },
        })

        pollTimer = window.setInterval(() => {
          const p = player
          if (!p || !ready || failed) return
          const d = Number(p.getDuration?.()) || 0
          const t = Number(p.getCurrentTime?.()) || 0
          if (d > 0) {
            stateRef.current({ videoId, time: t, duration: d })
          }
        }, 1200)
      })
      .catch(() => {
        if (!disposed) fail('无法连接同步控件，可直接点视频播放或重试。')
      })

    return () => {
      disposed = true
      window.clearInterval(pollTimer)
      window.clearTimeout(bufferTimer)
      window.clearTimeout(readyTimer)
      registerRef.current(null)
      try { player?.destroy() } catch { /* already removed */ }
      host.replaceChildren()
    }
  }, [id, videoId, attempt])

  return (
    <div className="yt-player">
      <div ref={hostRef} className="yt-embed-host" />
      {embedError && (
        <div className="yt-embed-help">
          <p role="alert">{embedError}</p>
          <div>
            <a href={youtubeWatchUrl(videoId, position)} target="_blank" rel="noopener">在 YouTube 打开</a>
            <button type="button" onClick={() => setAttempt(n => n + 1)}>重试播放</button>
          </div>
        </div>
      )}
    </div>
  )
}
