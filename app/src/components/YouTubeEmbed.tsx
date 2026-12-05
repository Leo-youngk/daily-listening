import { useEffect, useId, useRef } from 'react'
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
}

let ytApiPromise: Promise<NonNullable<Window['YT']>> | null = null

function loadYoutubeIframeApi(): Promise<NonNullable<Window['YT']>> {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'))
  if (window.YT?.Player) return Promise.resolve(window.YT)
  if (ytApiPromise) return ytApiPromise

  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      prev?.()
      if (window.YT?.Player) resolve(window.YT)
      else reject(new Error('YouTube IFrame API failed to initialize'))
    }
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://www.youtube.com/iframe_api"]')
    if (!existing) {
      const script = document.createElement('script')
      script.src = 'https://www.youtube.com/iframe_api'
      script.async = true
      script.onerror = () => reject(new Error('无法加载 YouTube 播放器脚本，请检查网络'))
      document.head.appendChild(script)
    }
  })
  return ytApiPromise
}

/**
 * YouTube IFrame 同步播放桥接组件：
 * - playsinline=1 完美适配 iPhone 17 Pro / 18 Pro Max 竖屏内联播放，不强制弹出全屏
 * - 将播放/暂停/进度/倍速/单句循环双向接入 PlayerContext，驱动双语字幕实时滚动与逐词查词
 */
export default function YouTubeEmbed({
  videoId,
  initialRate,
  onRegister,
  onStateChange,
}: {
  videoId: string
  initialRate: number
  onRegister: (bridge: YoutubeBridge | null) => void
  onStateChange: (state: {
    playing: boolean
    buffering: boolean
    time?: number
    duration?: number
    ended?: boolean
    error?: string | null
  }) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<YTPlayerInstance | null>(null)
  const id = useId().replace(/:/g, '')
  const registerRef = useRef(onRegister)
  const stateRef = useRef(onStateChange)
  const rateRef = useRef(initialRate)
  registerRef.current = onRegister
  stateRef.current = onStateChange
  rateRef.current = initialRate

  useEffect(() => {
    let disposed = false
    let pollTimer: number | null = null

    void loadYoutubeIframeApi()
      .then(YT => {
        if (disposed || !hostRef.current) return
        const mount = document.createElement('div')
        mount.id = `yt-player-${id}`
        hostRef.current.innerHTML = ''
        hostRef.current.appendChild(mount)

        const instance = new YT.Player(mount, {
          videoId,
          playerVars: {
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            enablejsapi: 1,
            iv_load_policy: 3,
            cc_load_policy: 0,
          },
          events: {
            onReady: event => {
              if (disposed) return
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
              registerRef.current(bridge)
              stateRef.current({
                playing: false,
                buffering: false,
                time: bridge.getTime(),
                duration: bridge.getDuration(),
                error: null,
              })
            },
            onStateChange: event => {
              if (disposed) return
              const code = event.data
              const target = event.target
              const time = Number(target.getCurrentTime?.()) || 0
              const duration = Number(target.getDuration?.()) || 0
              // 1=PLAYING, 2=PAUSED, 3=BUFFERING, 0=ENDED
              if (code === 1) {
                stateRef.current({ playing: true, buffering: false, time, duration, error: null })
              } else if (code === 3) {
                stateRef.current({ playing: false, buffering: true, time, duration })
              } else if (code === 0) {
                stateRef.current({ playing: false, buffering: false, time: duration || time, duration, ended: true })
              } else {
                stateRef.current({ playing: false, buffering: false, time, duration })
              }
            },
            onError: event => {
              if (disposed) return
              const msg = event.data === 101 || event.data === 150
                ? '该 YouTube 视频作者禁止嵌入播放，请换一个公开视频或直接导入播客'
                : 'YouTube 视频加载失败，请检查网络连接'
              stateRef.current({ playing: false, buffering: false, error: msg })
            },
          },
        })
        playerRef.current = instance

        pollTimer = window.setInterval(() => {
          const p = playerRef.current
          if (!p) return
          const d = Number(p.getDuration?.()) || 0
          const t = Number(p.getCurrentTime?.()) || 0
          if (d > 0) {
            stateRef.current({ playing: true, buffering: false, time: t, duration: d })
          }
        }, 1200)
      })
      .catch(err => {
        if (!disposed) {
          stateRef.current({
            playing: false,
            buffering: false,
            error: err instanceof Error ? err.message : 'YouTube 播放器加载失败',
          })
        }
      })

    return () => {
      disposed = true
      if (pollTimer !== null) window.clearInterval(pollTimer)
      registerRef.current(null)
      try {
        playerRef.current?.destroy()
      } catch {
        // ignore
      }
      playerRef.current = null
    }
  }, [id, videoId])

  return <div ref={hostRef} className="yt-embed-host" />
}
