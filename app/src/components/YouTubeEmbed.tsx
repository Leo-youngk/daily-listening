import { useEffect, useId, useRef, useState } from 'react'
import type { YoutubeBridge } from '../store/PlayerContext'
import { canStartYoutubePlayback, YoutubePlaybackHealth, youtubeHealthMessage, type YoutubeHealthIssue } from '../lib/youtube-playback-health'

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

function youtubeVisibleFraction(element: HTMLElement) {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return 0
  const viewport = window.visualViewport
  let left = Math.max(0, viewport?.offsetLeft ?? 0, rect.left)
  let top = Math.max(0, viewport?.offsetTop ?? 0, rect.top)
  let right = Math.min((viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth), rect.right)
  let bottom = Math.min((viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight), rect.bottom)
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = window.getComputedStyle(parent)
    if (style.display === 'none' || style.visibility === 'hidden') return 0
    const box = parent.getBoundingClientRect()
    if (/^(hidden|clip|auto|scroll)$/.test(style.overflowX)) {
      left = Math.max(left, box.left)
      right = Math.min(right, box.right)
    }
    if (/^(hidden|clip|auto|scroll)$/.test(style.overflowY)) {
      top = Math.max(top, box.top)
      bottom = Math.min(bottom, box.bottom)
    }
  }
  return Math.max(0, right - left) * Math.max(0, bottom - top) / (rect.width * rect.height)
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
  onFindPublisherAudio,
  onRegister,
  onStateChange,
}: {
  videoId: string
  initialRate: number
  retryToken?: number
  onRetry?: () => void
  onFindPublisherAudio?: () => void
  onRegister: (bridge: YoutubeBridge | null, videoId?: string) => void
  onStateChange: (state: {
    videoId?: string
    playing?: boolean
    buffering?: boolean
    time?: number
    duration?: number
    ended?: boolean
    autoplayBlocked?: boolean
    visibilityBlocked?: boolean
    error?: string | null
  }) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<YTPlayerInstance | null>(null)
  const id = useId().replace(/:/g, '')
  const [attempt, setAttempt] = useState(0)
  const [embedError, setEmbedError] = useState<string | null>(null)
  const [healthIssue, setHealthIssue] = useState<YoutubeHealthIssue | null>(null)
  const [diagnosticText, setDiagnosticText] = useState<string | null>(null)
  const [copiedDiagnostic, setCopiedDiagnostic] = useState(false)
  const diagnosticRef = useRef<Record<string, string | number | boolean | null>>({})
  const healthRef = useRef<YoutubePlaybackHealth | null>(null)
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
    const health = new YoutubePlaybackHealth()
    healthRef.current = health
    setEmbedError(null)
    setHealthIssue(null)
    setDiagnosticText(null)
    setCopiedDiagnostic(false)
    diagnosticRef.current = { videoId, attempt: retryToken ?? attempt, ready: false, state: -1, timeSec: 0, errorCode: null }

    const foreground = () => document.visibilityState === 'visible'
    const fraction = () => hostRef.current ? youtubeVisibleFraction(hostRef.current) : 0
    const visible = () => foreground() && fraction() > 0
    const clearHealth = () => {
      health.cancel()
      setHealthIssue(null)
      setDiagnosticText(null)
      setCopiedDiagnostic(false)
    }
    const stopHidden = () => {
      const active = health.active
      clearHealth()
      if (active && ready) {
        try { playerRef.current?.pauseVideo() } catch { /* the official player may already be suspended */ }
        stateRef.current({ videoId, playing: false, buffering: false })
      }
    }
    const onVisibilityChange = () => { if (!foreground()) stopHidden() }
    document.addEventListener('visibilitychange', onVisibilityChange)
    const observer = typeof IntersectionObserver !== 'undefined' && hostRef.current
      ? new IntersectionObserver(entries => {
        if (!disposed && entries.some(entry => entry.intersectionRatio === 0) && !visible() && health.active) stopHidden()
      }, { threshold: [0, 0.5, 1] })
      : null
    if (observer && hostRef.current) observer.observe(hostRef.current)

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
          clearHealth()
          diagnosticRef.current.errorCode = 'ready-timeout'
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
              diagnosticRef.current.ready = true
              diagnosticRef.current.errorCode = null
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
                play: () => {
                  // The API forbids starting automatic playback in a hidden or
                  // less-than-half-visible player, even after a delayed onReady.
                  if (!canStartYoutubePlayback(foreground(), fraction())) {
                    clearHealth()
                    setHealthIssue('visibility')
                    stateRef.current({ videoId, playing: false, buffering: false, visibilityBlocked: true })
                    return
                  }
                  setHealthIssue(null)
                  setDiagnosticText(null)
                  setCopiedDiagnostic(false)
                  health.intent(performance.now(), bridge.getTime())
                  try { target.playVideo() } catch { /* watchdog detects a failure to start */ }
                },
                pause: () => {
                  clearHealth()
                  try { target.pauseVideo() } catch { /* ignore */ }
                },
                seekTo: t => {
                  health.seek(performance.now(), Math.max(0, t))
                  setHealthIssue(issue => issue === 'stalled' || issue === 'not-started' ? null : issue)
                  try { target.seekTo(Math.max(0, t), true) } catch { /* ignore */ }
                },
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
              diagnosticRef.current.state = code
              diagnosticRef.current.timeSec = time
              const wasActive = health.active
              health.observe(code, performance.now(), time)
              if (health.active && !visible()) {
                stopHidden()
                return
              }
              if ((!wasActive && health.active) || code === 0) setHealthIssue(null)
              else if (code === 2) setHealthIssue(prev => prev === 'stalled' || prev === 'not-started' ? null : prev)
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
              clearHealth()
              setHealthIssue('autoplay-blocked')
              stateRef.current({ videoId, playing: false, buffering: false, autoplayBlocked: true, error: null })
            },
            onError: event => {
              if (disposed) return
              ready = false
              if (readyTimer !== null) { window.clearTimeout(readyTimer); readyTimer = null }
              registerRef.current(null, videoId)
              clearHealth()
              diagnosticRef.current.errorCode = event.data
              const msg = youtubeErrorMessage(event.data)
              setEmbedError(msg)
              stateRef.current({ videoId, playing: false, buffering: false, error: msg })
            },
          },
        })
        playerRef.current = instance
        try {
          const iframe = instance.getIframe?.()
          if (iframe) {
            iframe.setAttribute('title', 'YouTube 视频播放器')
            iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
            iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share')
          }
        } catch { /* optional API */ }

        pollTimer = window.setInterval(() => {
          const p = playerRef.current
          if (!p || !ready) return
          const d = Number(p.getDuration?.()) || 0
          const t = Number(p.getCurrentTime?.()) || 0
          diagnosticRef.current.timeSec = t
          if (!visible() && health.active) {
            stopHidden()
            return
          }
          const issue = health.poll(performance.now(), t, foreground())
          // Explicit autoplay/visibility guidance remains until a new attempt.
          setHealthIssue(prev => prev === 'autoplay-blocked' || prev === 'visibility' ? prev : issue)
          if (d > 0) {
            stateRef.current({ videoId, time: t, duration: d })
          }
        }, 1200)
      })
      .catch(err => {
        if (!disposed) {
          const msg = err instanceof Error ? err.message : 'YouTube 播放器加载失败'
          clearHealth()
          diagnosticRef.current.errorCode = 'script-load'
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
      health.cancel()
      observer?.disconnect()
      document.removeEventListener('visibilitychange', onVisibilityChange)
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

  // A resolved warning must not leave an old diagnostic snapshot attached to
  // a later stall in the same episode.
  useEffect(() => {
    setCopiedDiagnostic(false)
    setDiagnosticText(null)
  }, [healthIssue, embedError])

  const copyDiagnostic = async () => {
    const buildScript = document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]')
    const data = JSON.stringify({
      ...diagnosticRef.current,
      issue: healthIssue,
      noProgressSeconds: Math.floor((healthRef.current?.elapsedWithoutProgress(performance.now()) ?? 0) / 1000),
      displayMode: window.matchMedia('(display-mode: standalone)').matches ? 'standalone' : 'browser',
      onlineHint: navigator.onLine,
      visibility: document.visibilityState,
      build: buildScript ? new URL(buildScript.src, window.location.href).pathname.split('/').pop() : 'development',
    }, null, 2)
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(data)
      setCopiedDiagnostic(true)
    } catch { setDiagnosticText(data) }
  }

  const issueMessage = embedError ?? (healthIssue && youtubeHealthMessage(healthIssue))
  return (
    <>
      <div className="player-now-art yt-player-frame">
        <div ref={hostRef} className="yt-embed-host" />
      </div>
      {issueMessage && (
        <div className={embedError ? 'yt-embed-fallback yt-playback-diagnostic' : 'yt-playback-diagnostic'} role={embedError ? 'alert' : 'status'}>
          <p>{issueMessage}</p>
          <div className="yt-diagnostic-actions">
            {(healthIssue === 'visibility' || healthIssue === 'autoplay-blocked' || healthIssue === 'not-started') &&
              <button type="button" onClick={() => hostRef.current?.scrollIntoView({ block: 'center', inline: 'nearest' })}>返回视频</button>
            }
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
            {onFindPublisherAudio && <button type="button" onClick={onFindPublisherAudio}>查找发布方播客音频</button>}
            <button type="button" onClick={() => void copyDiagnostic()}>{copiedDiagnostic ? '已复制诊断' : '复制诊断'}</button>
          </div>
          {diagnosticText && <pre className="yt-diagnostic-text">{diagnosticText}</pre>}
        </div>
      )}
    </>
  )
}
