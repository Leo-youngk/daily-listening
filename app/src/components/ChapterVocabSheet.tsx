import { useEffect, useState } from 'react'
import { CheckIcon, RotateCcwIcon, SparklesIcon } from 'lucide-react'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { extractChapterVocab } from '../lib/ai'
import type { ExtractedVocabItem } from '../lib/ai'
import { useCards } from '../hooks/useCards'
import { addToReview, isMastered } from '../lib/srs'

/**
 * 章节高价值词汇 AI 精提面板：自动过滤已掌握词，支持一键勾选批量导入 FSRS 复习队列。
 */
export default function ChapterVocabSheet({
  bookId,
  chapterTitle,
  chapterText,
  onClose,
}: {
  bookId: string
  chapterTitle: string
  chapterText: string
  onClose: () => void
}) {
  const { cards } = useCards()
  const [items, setItems] = useState<ExtractedVocabItem[]>([])
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [doneCount, setDoneCount] = useState<number | null>(null)

  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setDoneCount(null)

    const knownWords = [...cards.values()]
      .filter(c => isMastered(c))
      .map(c => c.term)

    extractChapterVocab(
      { text: chapterText, chapterTitle, knownWords, limit: 12 },
      controller.signal,
    )
      .then(list => {
        if (!alive) return
        setItems(list)
        setSelected(new Set(list.map(i => i.term)))
        setLoading(false)
      })
      .catch(err => {
        if (!alive || controller.signal.aborted) return
        setError(err instanceof Error ? err.message : '提词失败，请重试')
        setLoading(false)
      })

    return () => {
      alive = false
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapterTitle, chapterText, attempt])

  const toggle = (term: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(term)) next.delete(term)
      else next.add(term)
      return next
    })
  }

  const onBatchAdd = async () => {
    const picked = items.filter(i => selected.has(i.term))
    if (!picked.length) return
    setSaving(true)
    try {
      for (let idx = 0; idx < picked.length; idx++) {
        const item = picked[idx]
        await addToReview({
          term: item.kind === 'phrase' ? item.term : (item.lemma || item.term),
          kind: item.kind,
          inBook: false,
          meaning: item.meaning,
          phonetic: item.phonetic || undefined,
          context: item.sentence ? {
            slug: bookId,
            i: idx,
            en: item.sentence,
            start: 0,
            end: 0,
            meaning: item.meaning,
          } : undefined,
        })
      }
      setDoneCount(picked.length)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose() }}>
      <SheetContent side="bottom" className="app-sheet sentence-ai-sheet">
        <div className="app-sheet-body no-scrollbar vertical-scroll">
          <div className="sai-header">
            <div className="sai-title-row">
              <SparklesIcon className="sai-sparkle" aria-hidden />
              <SheetTitle className="sai-title">本章高价值词精提</SheetTitle>
            </div>
            {items.length > 0 && (
              <button
                type="button"
                className="text-xs font-semibold text-[var(--primary)]"
                onClick={() => setSelected(selected.size === items.length ? new Set() : new Set(items.map(i => i.term)))}
              >
                {selected.size === items.length ? '取消全选' : '全选'}
              </button>
            )}
          </div>
          <p className="text-xs text-[var(--color-sub)] mb-3">
            已自动排除你 FSRS 词库中已掌握的词 · {chapterTitle}
          </p>

          {loading && (
            <div className="sai-skeletons" aria-busy>
              {[0, 1, 2, 3].map(i => <div key={i} className="skeleton h-16 w-full rounded-xl" />)}
            </div>
          )}

          {error && (
            <div className="sai-error">
              <p>{error}</p>
              <button type="button" className="pill-button is-soft is-small" onClick={() => setAttempt(a => a + 1)}>
                <RotateCcwIcon className="w-3.5 h-3.5" />
                重新提取
              </button>
            </div>
          )}

          {!loading && !error && items.length === 0 && (
            <p className="page-status">这一章没有发现新的超纲高价值词。</p>
          )}

          {!loading && items.length > 0 && (
            <div className="cv-list">
              {items.map(item => {
                const checked = selected.has(item.term)
                return (
                  <button
                    key={item.term}
                    type="button"
                    onClick={() => toggle(item.term)}
                    className={`cv-row ${checked ? 'is-selected' : ''}`}
                  >
                    <span className={`cv-check ${checked ? 'is-on' : ''}`} aria-hidden>
                      {checked && <CheckIcon className="w-3.5 h-3.5" />}
                    </span>
                    <div className="min-w-0 flex-1 text-left">
                      <div className="cv-head">
                        <strong lang="en">{item.term}</strong>
                        {item.phonetic && <span className="cv-ph">/{item.phonetic}/</span>}
                        {item.partOfSpeech && <span className="cv-pos">{item.partOfSpeech}</span>}
                      </div>
                      <p className="cv-meaning">{item.meaning}</p>
                      {item.reason && <p className="cv-reason">{item.reason}</p>}
                    </div>
                  </button>
                )
              })}
            </div>
          )}

          {items.length > 0 && (
            <button
              type="button"
              disabled={saving || selected.size === 0 || doneCount !== null}
              onClick={() => { void onBatchAdd() }}
              className={`pill-button is-large is-wide mt-4 ${doneCount !== null ? 'is-soft' : ''}`}
            >
              {doneCount !== null
                ? `已将 ${doneCount} 个词加入 FSRS 复习`
                : saving
                  ? '正在写入词库…'
                  : `加入 FSRS 复习（${selected.size}）`}
            </button>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
