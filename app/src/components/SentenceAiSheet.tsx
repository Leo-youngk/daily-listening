import { useEffect, useState } from 'react'
import { BookmarkCheckIcon, BookmarkIcon, CheckIcon, PlusIcon, RotateCcwIcon, SparklesIcon, Volume2Icon } from 'lucide-react'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { explainSentenceStream } from '../lib/ai'
import type { SentenceExplanation } from '../lib/ai'
import { saveSentenceNote } from '../lib/notes'
import { addToReview } from '../lib/srs'
import { normalizeTerm } from '../lib/lookup'
import { speakWord } from '../lib/clips'

export interface SentenceTarget {
  sentence: string
  surroundingContext?: string
  sourceType: 'book' | 'podcast'
  sourceId: string
  sourceTitle: string
  chapterIndex?: number
  paragraphIndex?: number
}

/**
 * AI 长难句精析抽屉：
 * 1) 毫秒级 L1/L2 缓存命中，或 SSE 流式 250ms 首字渲染；
 * 2) 输出中文意译、句子主干、从句成分拆解、地道短语（支持一键加入复习）、语境亮点；
 * 3) 一键收藏并高亮进个人难句笔记库。
 */
export default function SentenceAiSheet({
  target,
  onClose,
  onSaved,
}: {
  target: SentenceTarget
  onClose: () => void
  onSaved?: () => void
}) {
  const [data, setData] = useState<SentenceExplanation | null>(null)
  const [streaming, setStreaming] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [userNote, setUserNote] = useState('')
  const [savedState, setSavedState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [addedPhrases, setAddedPhrases] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setStreaming(true)
    setError(null)
    setData(null)
    setSavedState('idle')

    explainSentenceStream(
      {
        sentence: target.sentence,
        surroundingContext: target.surroundingContext,
        bookTitle: target.sourceTitle,
      },
      partial => {
        if (alive) setData(partial)
      },
      controller.signal,
    )
      .then(final => {
        if (!alive) return
        setData(final)
        setStreaming(false)
      })
      .catch(err => {
        if (!alive || controller.signal.aborted) return
        setError(err instanceof Error ? err.message : 'AI 解析失败，请重试')
        setStreaming(false)
      })

    return () => {
      alive = false
      controller.abort()
    }
  }, [target.sentence, target.surroundingContext, target.sourceTitle, attempt])

  const onSaveNote = async () => {
    setSavedState('saving')
    try {
      await saveSentenceNote({
        sourceType: target.sourceType,
        sourceId: target.sourceId,
        sourceTitle: target.sourceTitle,
        chapterIndex: target.chapterIndex,
        paragraphIndex: target.paragraphIndex,
        sentence: target.sentence,
        translation: data?.translation ?? '',
        backbone: data?.backbone ?? '',
        clauses: data?.clauses ?? [],
        keyPhrases: data?.keyPhrases ?? [],
        nuance: data?.nuance ?? '',
        userNote: userNote.trim() || undefined,
      })
      setSavedState('saved')
      onSaved?.()
    } catch {
      setSavedState('idle')
    }
  }

  const onAddPhrase = async (phrase: string, meaning: string) => {
    const term = normalizeTerm(phrase)
    if (!term) return
    await addToReview({
      term,
      kind: term.includes(' ') ? 'phrase' : 'word',
      inBook: false,
      meaning,
      context: {
        slug: target.sourceId,
        i: target.paragraphIndex ?? 0,
        en: target.sentence,
        zh: data?.translation || undefined,
        start: 0,
        end: 0,
        meaning,
      },
    })
    setAddedPhrases(prev => new Set(prev).add(phrase))
  }

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose() }}>
      <SheetContent side="bottom" className="app-sheet sentence-ai-sheet">
        <div className="app-sheet-body no-scrollbar vertical-scroll">
          <div className="sai-header">
            <div className="sai-title-row">
              <SparklesIcon className="sai-sparkle" aria-hidden />
              <SheetTitle className="sai-title">AI 长难句精析</SheetTitle>
            </div>
            <button
              type="button"
              className="sai-speak-btn"
              onClick={() => speakWord(target.sentence)}
              aria-label="朗读原句"
            >
              <Volume2Icon />
            </button>
          </div>

          <p className="sai-original" lang="en">{target.sentence}</p>

          {error && (
            <div className="sai-error">
              <p>{error}</p>
              <button type="button" className="pill-button is-soft is-small" onClick={() => setAttempt(a => a + 1)}>
                <RotateCcwIcon className="w-3.5 h-3.5" />
                重试
              </button>
            </div>
          )}

          {streaming && !data?.translation && !error && (
            <div className="sai-skeletons" aria-busy>
              <div className="skeleton h-4 w-1/3 rounded" />
              <div className="skeleton h-12 w-full rounded-lg" />
              <div className="skeleton h-4 w-1/4 rounded mt-2" />
              <div className="skeleton h-16 w-full rounded-lg" />
            </div>
          )}

          {data?.translation && (
            <section className="sai-section">
              <h4 className="sai-label">中文意译</h4>
              <p className="sai-translation">{data.translation}</p>
            </section>
          )}

          {data?.backbone && (
            <section className="sai-section">
              <h4 className="sai-label">句子主干</h4>
              <p className="sai-backbone">{data.backbone}</p>
            </section>
          )}

          {data && data.clauses.length > 0 && (
            <section className="sai-section">
              <h4 className="sai-label">语法与成分拆解</h4>
              <div className="sai-clauses">
                {data.clauses.map((c, idx) => (
                  <div key={idx} className="sai-clause-row">
                    <div className="sai-clause-head">
                      <span className="sai-clause-part" lang="en">{c.part}</span>
                      <span className="sai-clause-role">{c.role}</span>
                    </div>
                    {c.explain && <p className="sai-clause-explain">{c.explain}</p>}
                  </div>
                ))}
              </div>
            </section>
          )}

          {data && data.keyPhrases.length > 0 && (
            <section className="sai-section">
              <h4 className="sai-label">关键搭配 · 点击加入复习</h4>
              <div className="sai-phrases">
                {data.keyPhrases.map((p, idx) => {
                  const isAdded = addedPhrases.has(p.phrase)
                  return (
                    <div key={idx} className="sai-phrase-row">
                      <div className="min-w-0">
                        <strong className="sai-phrase-term" lang="en">{p.phrase}</strong>
                        <span className="sai-phrase-meaning">{p.meaning}</span>
                      </div>
                      <button
                        type="button"
                        disabled={isAdded}
                        onClick={() => { void onAddPhrase(p.phrase, p.meaning) }}
                        className={`row-button ${isAdded ? '' : 'is-accent'}`}
                      >
                        {isAdded ? <CheckIcon className="w-3.5 h-3.5 inline" /> : <PlusIcon className="w-3.5 h-3.5 inline" />}
                        {isAdded ? '已加' : '加入'}
                      </button>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {data?.nuance && (
            <section className="sai-section">
              <h4 className="sai-label">语境与表达亮点</h4>
              <p className="sai-nuance">{data.nuance}</p>
            </section>
          )}

          <div className="sai-note-box">
            <input
              type="text"
              value={userNote}
              onChange={e => setUserNote(e.target.value)}
              placeholder="可选：写一句自己的理解或批注…"
              className="sai-note-input"
            />
          </div>

          <button
            type="button"
            disabled={savedState === 'saving' || savedState === 'saved'}
            onClick={() => { void onSaveNote() }}
            className={`pill-button is-large is-wide ${savedState === 'saved' ? 'is-soft' : ''}`}
          >
            {savedState === 'saved' ? <BookmarkCheckIcon className="w-4 h-4" /> : <BookmarkIcon className="w-4 h-4" />}
            {savedState === 'saving' ? '正在保存…' : savedState === 'saved' ? '已收藏到难句笔记并高亮' : '收藏并高亮此句'}
          </button>
        </div>
      </SheetContent>
    </Sheet>
  )
}
