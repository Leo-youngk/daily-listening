import { useEffect, useId, useRef, useState } from 'react'
import type { YoutubeBridge } from '../store/PlayerContext'

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          videoId: string
          playerVars?: Record<string, string | number>
          events?: {
            onReady?: (e: { target: YTPlayerInstance }) => void
            onStateChange?: (e: { data: number; target: YTPlayerInstance }) => void
            onError?: (e: { data: number }) => void
            onAutoplayBlocked?: () => void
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
  getCurrentTime: () => number
  getDuration: () => number
  loadVideoById: (videoId: string, startSeconds?: number) => void
  destroy: () => void
  getIframe?: () => HTMLIFrameElement
}

export function youtubeErrorMessage(code: number): string {
  switch (code) {
    case 2: return 'YouTube 视频地址或播放参数无效（2）'
    case 5: return 'YouTube 播放器发生 HTML5 播放错误（5），请重试'
    case 100: return '该视频已删除、设为私密或无法找到（100）'
    case 101:
    case 150: return '视频作者不允许站内嵌入播放（101/150），可在 YouTube 打开'
    case 153: return 'YouTube 未识别当前播放页面的来源（153），可在 YouTube 打开'
    default: return 'YouTube 播放器发生错误（' + code + '），请重试或在 YouTube 打开'
  }
}

const YT_API_SCRIPT_SRC = 'https://www.youtube.com/iframe_api'
const YT_SCRIPT_TIMEOUT_MS = 12_000
const YT_READY_TIMEOUT_MS = 15_000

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

/**
 * YouTube IFrame 同步播放桥接组件：
 * - playsinline=1 适配 iPhone 竖屏内联播放，不强制全屏，不规避平台播放限制
 * - 失败后清除全局 Promise 污染并支持超时与重试
 */
export default function YouTubeEmbed({
  videoId,
  initialRate,
  retryToken,
  onRetry,
  onRegister,
  onStateChange,
}: {
  videoId: string
  initialRate: number
  retryToken?: number
  onRetry?: () => void
  onRegister: (bridge: YoutubeBridge | null, videoId?: string) => void
  onStateChange: (state: {
    videoId?: string
    playing?: boolean
    buffering?: boolean
    time?: number
    duration?: number
    ended?: boolean
    autoplayBlocked?: boolean
    error?: string | null
  }) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<YTPlayerInstance | null>(null)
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
    let disposed = false
    let ready = false
    let pollTimer: number | null = null
    let readyTimer: number | null = null
    setEmbedError(null)

    void loadYoutubeIframeApi()
      .then(YT => {
        if (disposed || !hostRef.current) return
        const mount = document.createElement('div')
        mount.id = `yt-player-${id}-${attempt}`
        hostRef.current.innerHTML = ''
        hostRef.current.appendChild(mount)

        readyTimer = window.setTimeout(() => {
          if (disposed || ready) return
          const msg = 'YouTube 播放器初始化超时，请点击重试'
          registerRef.current(null, videoId)
          setEmbedError(msg)
          stateRef.current({ videoId, playing: false, buffering: false, error: msg })
        }, YT_READY_TIMEOUT_MS)

        const instance = new YT.Player(mount, {
          videoId,
          playerVars: {
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            enablejsapi: 1,
            origin: window.location.origin,
            iv_load_policy: 3,
            cc_load_policy: 0,
          },
          events: {
            onReady: event => {
              if (disposed) return
              ready = true
              if (readyTimer !== null) { window.clearTimeout(readyTimer); readyTimer = null }
              setEmbedError(null)
              const target = event.target
              playerRef.current = target
              try {
                target.setPlaybackRate(rateRef.current)
              } catch {
                // ignore unsupported rate
              }
              const bridge: YoutubeBridge = {
                videoId,
                play: () => { try { target.playVideo() } catch { /* ignore */ } },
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
              stateRef.current({
                videoId,
                playing: false,
                buffering: false,
                time: bridge.getTime(),
                duration: bridge.getDuration(),
                error: null,
              })
              registerRef.current(bridge, videoId)
            },
            onStateChange: event => {
              if (disposed) return
              const code = event.data
              const target = event.target
              const time = Number(target.getCurrentTime?.()) || 0
              const duration = Number(target.getDuration?.()) || 0
              // 1=PLAYING, 2=PAUSED, 3=BUFFERING, 0=ENDED
              if (code === 1) {
                stateRef.current({ videoId, playing: true, buffering: false, time, duration, error: null })
              } else if (code === 3) {
                stateRef.current({ videoId, playing: false, buffering: true, time, duration })
              } else if (code === 0) {
                stateRef.current({ videoId, playing: false, buffering: false, time: duration || time, duration, ended: true })
              } else {
                stateRef.current({ videoId, playing: false, buffering: false, time, duration })
              }
            },
            onAutoplayBlocked: () => {
              if (disposed) return
              stateRef.current({ videoId, playing: false, buffering: false, autoplayBlocked: true, error: null })
            },
            onError: event => {
              if (disposed) return
              ready = false
              if (readyTimer !== null) { window.clearTimeout(readyTimer); readyTimer = null }
              registerRef.current(null, videoId)
              const msg = youtubeErrorMessage(event.data)
              setEmbedError(msg)
              stateRef.current({ videoId, playing: false, buffering: false, error: msg })
            },
          },
        })
        playerRef.current = instance
        try { instance.getIframe?.().setAttribute('title', 'YouTube 视频播放器') } catch { /* optional API */ }

        pollTimer = window.setInterval(() => {
          const p = playerRef.current
          if (!p || !ready) return
          const d = Number(p.getDuration?.()) || 0
          const t = Number(p.getCurrentTime?.()) || 0
          if (d > 0) {
            stateRef.current({ videoId, time: t, duration: d })
          }
        }, 1200)
      })
      .catch(err => {
        if (!disposed) {
          const msg = err instanceof Error ? err.message : 'YouTube 播放器加载失败'
          setEmbedError(msg)
          stateRef.current({
            videoId,
            playing: false,
            buffering: false,
            error: msg,
          })
        }
      })

    return () => {
      disposed = true
      if (pollTimer !== null) window.clearInterval(pollTimer)
      if (readyTimer !== null) window.clearTimeout(readyTimer)
      registerRef.current(null, videoId)
      try {
        playerRef.current?.destroy()
      } catch {
        // ignore
      }
      playerRef.current = null
    }
  }, [id, videoId, attempt, retryToken])

  return (
    <div className="yt-embed-host">
      <div ref={hostRef} className="yt-embed-host" />
      {embedError && (
        <div className="yt-embed-fallback" role="alert">
          <p>{embedError}</p>
          <button
            type="button"
            className="pill-button is-small is-soft"
            onClick={() => {
              resetYoutubeIframeApiLoader()
              if (onRetry) onRetry()
              else setAttempt(n => n + 1)
            }}
          >
            重新加载播放器
          </button>
          <a href={"https://www.youtube.com/watch?v=" + encodeURIComponent(videoId)} target="_blank" rel="noreferrer">在 YouTube 打开</a>
        </div>
      )}
    </div>
  )
}
