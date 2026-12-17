/**
 * Reactive hook bridging Player UI with the independent TranslationScheduler & SubtitleTranslationStore.
 * - Starts/resumes automatic streaming translation idempotently whenever untranslated English captions exist.
 * - Pauses non-essential requests when hideZh is enabled; resumes immediately when re-enabled.
 * - Updates only the changed sentence translation map (never reloads the whole TalkData object).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Sentence, TalkData } from '../lib/types'
import {
  getCachedTranslationsSync,
  hydrateEpisodeTranslations,
  isValidTranslationText,
  subscribeTranslationStore,
} from '../lib/translation-store'
import { translationScheduler } from '../lib/translation-scheduler'
import type { TranslationTaskSnapshot } from '../lib/translation-scheduler'

export interface EpisodeTranslationState {
  translations: ReadonlyMap<number, string>
  task: TranslationTaskSnapshot | null
  retry: () => void
}

const EMPTY_SENTENCES: Sentence[] = []
const EMPTY_TRANSLATIONS = new Map<number, string>()

export function useEpisodeTranslations(params: {
  talk: TalkData | null
  currentTime: number
  playbackRate: number
  hideZh: boolean
  /** The background engine translates this episode; the in-app scheduler stays idle. */
  engineManaged?: boolean
}): EpisodeTranslationState {
  const { talk, currentTime, playbackRate, hideZh } = params
  const engineManaged = Boolean(params.engineManaged)
  const episodeId = talk?.slug ?? null
  const sentences = talk?.sentences ?? EMPTY_SENTENCES
  const isCustom = Boolean(talk?.isCustom)
  const needsTranslation = useMemo(
    () => !engineManaged && isCustom && sentences.length > 0 && sentences.some(s => !isValidTranslationText(s.zh)),
    [engineManaged, isCustom, sentences],
  )

  const [translations, setTranslations] = useState<Map<number, string>>(() =>
    episodeId && sentences.length ? getCachedTranslationsSync(episodeId, sentences) : EMPTY_TRANSLATIONS,
  )
  const [task, setTask] = useState<TranslationTaskSnapshot | null>(() =>
    episodeId ? translationScheduler.getSnapshot(episodeId) : null,
  )

  const currentTimeRef = useRef(currentTime)
  currentTimeRef.current = currentTime
  const playbackRateRef = useRef(playbackRate)
  playbackRateRef.current = playbackRate

  // Re-initialize from L1 + hydrate from L2 whenever episode or sentence list changes
  useEffect(() => {
    if (!episodeId || !sentences.length) {
      setTranslations(prev => (prev.size ? EMPTY_TRANSLATIONS : prev))
      setTask(prev => (prev !== null ? null : prev))
      return
    }
    let alive = true
    const syncMap = getCachedTranslationsSync(episodeId, sentences)
    setTranslations(prev => {
      if (prev.size === syncMap.size) {
        let same = true
        for (const [k, v] of syncMap) {
          if (prev.get(k) !== v) { same = false; break }
        }
        if (same) return prev
      }
      return syncMap
    })

    void hydrateEpisodeTranslations(episodeId, sentences).then(({ translations: hydrated }) => {
      if (!alive || !hydrated.size) return
      setTranslations(prev => {
        let changed = false
        for (const [id, zh] of hydrated) {
          if (prev.get(id) !== zh) { changed = true; break }
        }
        if (!changed) return prev
        const next = new Map(prev)
        for (const [id, zh] of hydrated) next.set(id, zh)
        return next
      })
    })

    const unsubStore = subscribeTranslationStore((updatedEpisodeId, delta) => {
      if (!alive || updatedEpisodeId !== episodeId) return
      setTranslations(prev => {
        let changed = false
        for (const [id, zh] of delta) {
          if (prev.get(id) !== zh) { changed = true; break }
        }
        if (!changed) return prev
        const next = new Map(prev)
        for (const [id, zh] of delta) next.set(id, zh)
        return next
      })
    })

    const unsubScheduler = translationScheduler.subscribe((updatedEpisodeId, snapshot) => {
      if (!alive || updatedEpisodeId !== episodeId) return
      setTask(snapshot)
    })

    return () => {
      alive = false
      unsubStore()
      unsubScheduler()
    }
  }, [episodeId, sentences])

  // Idempotently ensure automatic translation is scheduled whenever English captions need Chinese
  useEffect(() => {
    if (!episodeId || !talk || !needsTranslation) return
    const snap = translationScheduler.ensureEpisode({
      episodeId,
      title: talk.title,
      sentences,
      currentTime: currentTimeRef.current,
      playbackRate: playbackRateRef.current,
      hideZh,
      cacheable: Boolean(talk.youtubeId || talk.originalAudioUrl),
      isCustom: talk.isCustom,
    })
    setTask(snap)
  }, [episodeId, talk, sentences, needsTranslation, hideZh])

  useEffect(() => {
    if (!episodeId) return
    return () => translationScheduler.deactivateEpisode(episodeId)
  }, [episodeId])

  // Handing over to the engine: stop any in-app requests for this episode (results are kept).
  useEffect(() => {
    if (episodeId && engineManaged) translationScheduler.cancelEpisode(episodeId)
  }, [episodeId, engineManaged])

  // Sync hideZh toggle without re-creating the task
  useEffect(() => {
    if (!episodeId || !needsTranslation) return
    translationScheduler.setHideZh(episodeId, hideZh)
  }, [episodeId, needsTranslation, hideZh])

  // Feed playback position & speed to the predictive buffer scheduler
  useEffect(() => {
    if (!episodeId || !needsTranslation || hideZh) return
    translationScheduler.updatePlaybackPosition(episodeId, currentTime, playbackRate)
  }, [episodeId, needsTranslation, hideZh, currentTime, playbackRate])

  const retry = useCallback(() => {
    if (!episodeId) return
    translationScheduler.retryEpisode(episodeId)
  }, [episodeId])

  return { translations, task, retry }
}

export function resolveSentenceZh(sentence: Sentence, translations: ReadonlyMap<number, string>): string {
  return translations.get(sentence.i) || sentence.zh || ''
}
