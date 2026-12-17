/**
 * Player-side bridge to the background engine. The player only supplies a
 * playback position (priority hint) and renders progress; it never decides
 * whether cloud work continues.
 */
import { useEffect, useRef, useState } from 'react'
import type { EngineProgress } from '../../shared/engine-protocol'
import { engineSync, registerWithEngine } from '../lib/engine-client'
import type { TalkData } from '../lib/types'

export interface EngineEpisodeState {
  /** The engine owns captions and translation for this episode. */
  managed: boolean
  progress: EngineProgress | null
}

export function useEngineEpisode(params: {
  talk: TalkData | null
  time: number
  onCaptionsChanged: () => void
}): EngineEpisodeState {
  const { talk, time } = params
  const slug = talk?.isCustom ? talk.slug : null
  const engineId = talk?.engineId
  const [progress, setProgress] = useState<EngineProgress | null>(null)
  const [registered, setRegistered] = useState<boolean>(Boolean(engineId))
  // YouTube videos and remote podcast audio belong to the engine from the first render,
  // so no in-app caption/ASR job starts while registration is still in flight.
  const capable = Boolean(slug && (talk?.youtubeId || talk?.originalAudioUrl))
  const [failed, setFailed] = useState(false)
  const refresh = useRef(params.onCaptionsChanged)
  refresh.current = params.onCaptionsChanged
  const seenRevision = useRef<string | null>(null)
  const loadedRevision = useRef<string | undefined>(undefined)
  loadedRevision.current = talk?.engineRev

  useEffect(() => {
    setRegistered(Boolean(engineId))
    setFailed(false)
    if (!slug || engineId || !capable) return
    let alive = true
    void registerWithEngine(slug, time).then(ok => {
      if (!alive) return
      if (!ok) { setFailed(true); return }
      setRegistered(true)
      refresh.current()
    }, () => { if (alive) setFailed(true) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, engineId, capable])

  useEffect(() => {
    if (!slug || !registered) return
    seenRevision.current = null
    return engineSync.watch(slug, (next, revision) => {
      setProgress(next)
      // A new caption revision was written to IndexedDB: reload the talk once.
      if (revision && seenRevision.current !== revision) {
        seenRevision.current = revision
        if (revision !== loadedRevision.current) refresh.current()
      }
    })
  }, [slug, registered])

  useEffect(() => {
    if (slug && registered) engineSync.reportPlayhead(slug, time)
  }, [slug, registered, time])

  return { managed: Boolean(slug && (registered || (capable && !failed))), progress }
}
