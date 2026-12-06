import { ContextMenu } from 'radix-ui'
import ActionMenu, { MenuItem, MenuLabel } from '../components/ActionMenu'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  BookmarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MinusIcon,
  PlusIcon,
  SparklesIcon,
} from 'lucide-react'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { getBook, loadBookToc, loadChapter, prefetchChapter, updateBookProgress } from '../lib/books'
import type { BookChapterRecord, BookRecord } from '../lib/db'
import { loadSettings, saveSettings } from '../lib/storage'
import type { ReaderFont, ReaderTheme } from '../lib/types'
import { normalizeTerm, tokenizeSentence } from '../lib/lookup'
import { prefetchLookup } from '../lib/dict'
import { useCards } from '../hooks/useCards'
import { useSentenceNotes } from '../lib/notes'
import { goBack } from '../hooks/useHashRoute'
import DictPanel from '../components/DictPanel'
import type { DictTarget } from '../components/DictPanel'
import SentenceAiSheet from '../components/SentenceAiSheet'
import type { SentenceTarget } from '../components/SentenceAiSheet'
import ChapterVocabSheet from '../components/ChapterVocabSheet'

function splitSentences(paragraph: string): string[] {
  const parts = paragraph
    .split(/(?<=[.!?]["”’')]*)\s+(?=[A-Z0-9"“‘'(])/)
    .map(s => s.trim())
    .filter(Boolean)
  return parts.length ? parts : [paragraph]
}

const ReaderParagraph = memo(function ReaderParagraph({
  paragraph,
  paragraphIndex,
  learningSet,
  notedSet,
  onWord,
  onPrefetch,
  onExplainSentence,
}: {
  paragraph: string
  paragraphIndex: number
  learningSet: Set<string>
  notedSet: Set<string>
  onWord: (word: string, wordIndex: number, sentence: string, paragraphIndex: number) => void
  onPrefetch: (sentence: string, wordIndex: number) => void
  onExplainSentence: (sentence: string, paragraph: string, paragraphIndex: number) => void
}) {
  const sentences = useMemo(() => splitSentences(paragraph), [paragraph])
  const coarsePointer = useMemo(() => window.matchMedia('(pointer: coarse)').matches, [])

  return (
    <p className="reader-paragraph" lang="en">
      {sentences.map((sentence, sIdx) => {
        const tokens = tokenizeSentence(sentence)
        const isNoted = notedSet.has(sentence.trim())
        const nodes: ReactNode[] = []
        let cursor = 0
        tokens.forEach((token, wIdx) => {
          if (token.start > cursor) {
            nodes.push(<span key={`g-${wIdx}`}>{sentence.slice(cursor, token.start)}</span>)
          }
          const norm = normalizeTerm(token.text)
          const isLearning = learningSet.has(norm)
          nodes.push(
            <span
              key={`w-${wIdx}`}
              onPointerDown={e => {
                if (e.pointerType === 'mouse' && e.button !== 0) return
                onPrefetch(sentence, wIdx)
              }}
              onClick={e => {
                // 如果用户正在拖选长句文本，不触发单击查词
                const sel = window.getSelection()?.toString().trim()
                if (sel && sel.length > token.text.length + 2) return
                e.stopPropagation()
                onWord(token.text, wIdx, sentence, paragraphIndex)
              }}
              className={`reader-word ${isLearning ? 'is-learning' : ''}`}
            >
              {token.text}
            </span>,
          )
          cursor = token.end
        })
        if (cursor < sentence.length) {
          nodes.push(<span key="tail">{sentence.slice(cursor)}</span>)
        }

        return (
          <ContextMenu.Root key={sIdx}>
          <ContextMenu.Trigger asChild disabled={coarsePointer}>
          <span tabIndex={0} role="group" aria-keyshortcuts="Enter" aria-description="按回车解析此句" className={`reader-sentence ${isNoted ? 'is-noted' : ''}`} onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); onExplainSentence(sentence, paragraph, paragraphIndex) }
          }}>

            {nodes}
            {sIdx < sentences.length - 1 ? ' ' : ''}
          </span></ContextMenu.Trigger>
          <ContextMenu.Portal><ContextMenu.Content className="app-menu">
            <ContextMenu.Item className="app-menu-item" onSelect={() => onExplainSentence(sentence, paragraph, paragraphIndex)}>解析这句</ContextMenu.Item>
            <ContextMenu.Item className="app-menu-item" onSelect={() => { void navigator.clipboard.writeText(window.getSelection()?.toString() || sentence) }}>复制</ContextMenu.Item>
          </ContextMenu.Content></ContextMenu.Portal>
          </ContextMenu.Root>
        )
      })}
    </p>
  )
})

const READER_THEMES: { key: ReaderTheme; label: string; swatch: string }[] = [
  { key: 'white', label: '纯白', swatch: '#FFFFFF' },
  { key: 'paper', label: '暖纸', swatch: '#F8F5EE' },
  { key: 'dark', label: '深邃', swatch: '#141416' },
]

const READER_FONTS: { key: ReaderFont; label: string }[] = [
  { key: 'serif', label: '经典衬线 Serif' },
  { key: 'sans', label: '现代无衬线 Sans' },
]

/**
 * Apple Books / Foliate 极简杂志风沉浸式阅读器：
 * - 单击任意单词：秒开词典（离线 ECDICT + Gemini 本句语境判义 + 加入 FSRS 复习）
 * - 长按句子或选中任意段落/长句：流式 AI 长难句语法拆解、意译与一键高亮收藏
 * - 顶栏一键「AI 提词」：自动过滤已掌握词，批量导入本章高价值词汇
 */
export default function BookReader({ bookId }: { bookId: string }) {
  const { cards } = useCards()
  const { notes } = useSentenceNotes()
  const scrollRef = useRef<HTMLDivElement>(null)
  const flushProgressRef = useRef<(() => void) | null>(null)
  const didRestorePosition = useRef(false)

  const [book, setBook] = useState<BookRecord | null>(null)
  const [chapterIndex, setChapterIndex] = useState(0)
  const [chapter, setChapter] = useState<BookChapterRecord | null>(null)
  const [toc, setToc] = useState<{ index: number; title: string; wordCount: number }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const initialSettings = useMemo(() => loadSettings(), [])
  const [readerTheme, setReaderTheme] = useState<ReaderTheme>(initialSettings.readerTheme)
  const [readerFont, setReaderFont] = useState<ReaderFont>(initialSettings.readerFont)
  const [fontSize, setFontSize] = useState<number>(initialSettings.readerFontSize)
  const [lineHeight, setLineHeight] = useState<number>(initialSettings.readerLineHeight)

  const [tocOpen, setTocOpen] = useState(false)
  const [typoOpen, setTypoOpen] = useState(false)
  const [vocabOpen, setVocabOpen] = useState(false)
  const [dictTarget, setDictTarget] = useState<DictTarget | null>(null)
  const [sentenceTarget, setSentenceTarget] = useState<SentenceTarget | null>(null)
  const [selectedText, setSelectedText] = useState<string>('')

  const learningSet = useMemo(() => {
    const out = new Set<string>()
    for (const card of cards.values()) {
      if (card.status === 'learning') out.add(card.term)
    }
    return out
  }, [cards])

  const notedSet = useMemo(() => {
    const out = new Set<string>()
    for (const n of notes) {
      if (n.sourceType === 'book' && n.sourceId === bookId) out.add(n.sentence.trim())
    }
    return out
  }, [notes, bookId])

  const chapterNotes = useMemo(
    () => notes.filter(n => n.sourceType === 'book' && n.sourceId === bookId && n.chapterIndex === chapterIndex),
    [notes, bookId, chapterIndex],
  )

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    Promise.all([getBook(bookId), loadBookToc(bookId)])
      .then(([foundBook, tocList]) => {
        if (!alive) return
        if (!foundBook) {
          setError('未找到这本书籍，可能已被删除')
          setLoading(false)
          return
        }
        setBook(foundBook)
        setToc(tocList)
        setChapterIndex(Math.min(foundBook.currentChapter, Math.max(0, foundBook.chapterCount - 1)))
      })
      .catch(() => {
        if (alive) {
          setError('书籍加载失败，请返回重试')
          setLoading(false)
        }
      })
    return () => { alive = false }
  }, [bookId])

  useEffect(() => {
    if (!book) return
    let alive = true
    setLoading(true)
    setError(null)
    loadChapter(book.id, chapterIndex)
      .then(ch => {
        if (!alive) return
        if (!ch) throw new Error('章节不存在')
        setChapter(ch)
        setLoading(false)
        // Prefetch adjacent chapters so flipping chapters is instant (<1ms)
        if (chapterIndex + 1 < book.chapterCount) prefetchChapter(book.id, chapterIndex + 1)
        if (chapterIndex - 1 >= 0) prefetchChapter(book.id, chapterIndex - 1)

      })
      .catch(() => {
        if (alive) {
          setError('章节读取失败')
          setLoading(false)
        }
      })
    return () => { alive = false }
  }, [book, chapterIndex])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || !book || !chapter || chapter.index !== chapterIndex || loading || error) return

    const maxScroll = () => Math.max(0, el.scrollHeight - el.clientHeight)
    const resumeRatio = !didRestorePosition.current && chapterIndex === book.currentChapter
      ? book.chapterProgress
      : 0
    el.scrollTop = Math.round(maxScroll() * resumeRatio)
    didRestorePosition.current = true

    let timer: number | undefined
    let savedTop = el.scrollTop
    let pendingRatio: number | undefined
    const persist = () => {
      window.clearTimeout(timer)
      const ratio = pendingRatio
      if (ratio === undefined) return
      pendingRatio = undefined
      void updateBookProgress(book.id, chapterIndex, ratio, book.chapterCount).catch(error => {
        console.error('save reading progress failed', error)
      })
    }
    const capture = () => {
      if (el.scrollTop === savedTop) return
      savedTop = el.scrollTop
      pendingRatio = savedTop / Math.max(1, maxScroll())
    }
    const onScroll = () => {
      capture()
      window.clearTimeout(timer)
      if (pendingRatio !== undefined) timer = window.setTimeout(persist, 350)
    }
    const flush = () => {
      capture()
      persist()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    flushProgressRef.current = flush
    el.addEventListener('scroll', onScroll, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flush)
    return () => {
      flushProgressRef.current = null
      el.removeEventListener('scroll', onScroll)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', flush)
      persist()
    }
  }, [book, chapter, chapterIndex, loading, error])

  // Listen to browser text selection so user can highlight any phrase/multi-sentence span for AI
  useEffect(() => {
    const onSelectionChange = () => {
      const text = window.getSelection()?.toString().trim() ?? ''
      if (text.length >= 12 && text.length <= 1000 && /[A-Za-z]/.test(text)) {
        setSelectedText(text)
      } else {
        setSelectedText('')
      }
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [])

  const applyTheme = (theme: ReaderTheme) => {
    setReaderTheme(theme)
    saveSettings({ readerTheme: theme })
  }
  const applyFont = (font: ReaderFont) => {
    setReaderFont(font)
    saveSettings({ readerFont: font })
  }
  const stepFontSize = (delta: number) => {
    const next = Math.max(15, Math.min(26, fontSize + delta))
    setFontSize(next)
    saveSettings({ readerFontSize: next })
  }
  const stepLineHeight = (delta: number) => {
    const next = Math.max(1.5, Math.min(2.2, Number((lineHeight + delta).toFixed(2))))
    setLineHeight(next)
    saveSettings({ readerLineHeight: next })
  }

  const onWord = useCallback((word: string, wordIndex: number, sentence: string, paragraphIndex: number) => {
    setDictTarget({
      word,
      wordIndex,
      sentence,
      slug: bookId,
      sentenceIdx: chapterIndex * 1000 + paragraphIndex,
    })
  }, [bookId, chapterIndex])

  const onPrefetch = useCallback((sentence: string, wordIndex: number) => {
    prefetchLookup(sentence, wordIndex)
  }, [])

  const onExplainSentence = useCallback((sentence: string, paragraph: string, paragraphIndex: number) => {
    setSelectedText('')
    window.getSelection()?.removeAllRanges()
    setSentenceTarget({
      sentence,
      surroundingContext: paragraph,
      sourceType: 'book',
      sourceId: bookId,
      sourceTitle: book?.title ?? '英文阅读',
      chapterIndex,
      paragraphIndex,
    })
  }, [bookId, book?.title, chapterIndex])

  const goChapter = (nextIndex: number) => {
    if (!book) return
    const clamped = Math.max(0, Math.min(book.chapterCount - 1, nextIndex))
    if (clamped === chapterIndex) return
    flushProgressRef.current?.()
    setChapterIndex(clamped)
    void updateBookProgress(book.id, clamped, 0, book.chapterCount).catch(error => {
      console.error('save reading progress failed', error)
    })
  }

  const chapterFullText = useMemo(
    () => (chapter ? chapter.paragraphs.join('\n\n') : ''),
    [chapter],
  )

  return (
    <div className={`reader-shell is-theme-${readerTheme} is-font-${readerFont}`}>
      {/* 极简顶部导航栏 */}
      <header className="reader-topbar">
        <button
          type="button"
          className="reader-icon-btn"
          aria-label="返回书架"
          onClick={() => { flushProgressRef.current?.(); goBack('/books') }}
        >
          <ChevronLeftIcon className="w-5 h-5" />
        </button>

        <button className="reader-topbar-title" type="button" aria-label="目录" onClick={() => setTocOpen(true)}>
          <span className="truncate" lang="en">{book?.title ?? '阅读'}</span>
          {book && (
            <small className="tabular-nums">
              第 {chapterIndex + 1} / {book.chapterCount} 章
            </small>
          )}
        </button>

        <ActionMenu label="阅读选项">
          <MenuItem className="app-menu-item" disabled={!chapter} onSelect={() => setVocabOpen(true)}>提取本章词汇</MenuItem>
          <MenuItem className="app-menu-item" onSelect={() => setTypoOpen(true)}>排版设置</MenuItem>
          <MenuLabel className="quiet-menu-label">选中文字可解析</MenuLabel>
        </ActionMenu>
      </header>

      {/* 杂志级正文阅读区 */}
      <main ref={scrollRef} className="reader-scroll vertical-scroll">
        <article
          className="reader-article"
          style={{
            fontSize: `${fontSize}px`,
            lineHeight,
          }}
        >
          {error ? (
            <div className="page-status">
              <p>{error}</p>
              <button type="button" className="pill-button is-soft is-small" onClick={() => { flushProgressRef.current?.(); goBack('/books') }}>
                返回书架
              </button>
            </div>
          ) : loading || chapter?.index !== chapterIndex ? (
            <div className="space-y-4 py-8" aria-busy>
              <div className="skeleton h-4 w-24 rounded" />
              <div className="skeleton h-8 w-2/3 rounded" />
              <div className="skeleton h-24 w-full rounded-lg mt-6" />
              <div className="skeleton h-28 w-full rounded-lg" />
              <div className="skeleton h-24 w-full rounded-lg" />
            </div>
          ) : (
            <>
              <header className="reader-chapter-head">
                <p className="reader-chapter-index">
                  Chapter {String(chapterIndex + 1).padStart(2, '0')}
                  <span aria-hidden>·</span>
                  <span>{chapter.wordCount} words</span>
                  {chapterNotes.length > 0 && (
                    <>
                      <span aria-hidden>·</span>
                      <span>{chapterNotes.length} 条笔记</span>
                    </>
                  )}
                </p>
                <h1 className="reader-chapter-title" lang="en">{chapter.title}</h1>
              </header>


              <div className="reader-prose">
                {chapter.paragraphs.map((para, pIdx) => (
                  <ReaderParagraph
                    key={`${chapterIndex}-${pIdx}`}
                    paragraph={para}
                    paragraphIndex={pIdx}
                    learningSet={learningSet}
                    notedSet={notedSet}
                    onWord={onWord}
                    onPrefetch={onPrefetch}
                    onExplainSentence={onExplainSentence}
                  />
                ))}
              </div>

              {/* 本章已收藏难句回顾 */}
              {chapterNotes.length > 0 && (
                <section className="reader-chapter-notes" aria-label="本章已收藏难句">
                  <h3>
                    <BookmarkIcon className="w-4 h-4" />
                    本章难句笔记（{chapterNotes.length}）
                  </h3>
                  <div className="space-y-3">
                    {chapterNotes.map(n => (
                      <div key={n.id} className="reader-note-card">
                        <p className="reader-note-en" lang="en">{n.sentence}</p>
                        {n.translation && <p className="reader-note-zh">{n.translation}</p>}
                        {n.userNote && <p className="reader-note-self">批注：{n.userNote}</p>}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* 章节翻页导航 */}
              {book && (
                <nav className="reader-pager" aria-label="章节导航">
                  <button
                    type="button"
                    disabled={chapterIndex <= 0}
                    onClick={() => goChapter(chapterIndex - 1)}
                    className="reader-pager-btn"
                  >
                    <ChevronLeftIcon className="w-4 h-4" />
                    上一章
                  </button>
                  <span className="reader-pager-pos tabular-nums">
                    {chapterIndex + 1} / {book.chapterCount}
                  </span>
                  <button
                    type="button"
                    disabled={chapterIndex >= book.chapterCount - 1}
                    onClick={() => goChapter(chapterIndex + 1)}
                    className="reader-pager-btn"
                  >
                    下一章
                    <ChevronRightIcon className="w-4 h-4" />
                  </button>
                </nav>
              )}
            </>
          )}
        </article>
      </main>

      {/* 文本划选浮动 AI 工具条 */}
      {selectedText && (
        <div className="reader-selection-bar">
          <button
            type="button"
            className="pill-button is-small"
            onClick={() => onExplainSentence(selectedText, selectedText, 0)}
          >
            <SparklesIcon className="w-3.5 h-3.5" />
            AI 解析选中句并收藏
          </button>
        </div>
      )}

      {/* 目录抽屉 */}
      <Sheet open={tocOpen} onOpenChange={setTocOpen}>
        <SheetContent side="bottom" className="app-sheet">
          <div className="app-sheet-body no-scrollbar vertical-scroll">
            <SheetTitle className="text-base font-bold mb-3">目录（{toc.length} 章）</SheetTitle>
            <div className="reader-toc-list">
              {toc.map(item => (
                <button
                  key={item.index}
                  type="button"
                  onClick={() => {
                    goChapter(item.index)
                    setTocOpen(false)
                  }}
                  className={`reader-toc-item ${item.index === chapterIndex ? 'is-current' : ''}`}
                >
                  <span className="reader-toc-num tabular-nums">{String(item.index + 1).padStart(2, '0')}</span>
                  <span className="reader-toc-title truncate" lang="en">{item.title}</span>
                  <span className="reader-toc-words tabular-nums">{item.wordCount} 词</span>
                </button>
              ))}
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* Apple Books 风格排版设置面板 */}
      <Sheet open={typoOpen} onOpenChange={setTypoOpen}>
        <SheetContent side="bottom" className="app-sheet">
          <div className="app-sheet-body no-scrollbar vertical-scroll">
            <SheetTitle className="text-base font-bold mb-4">阅读排版</SheetTitle>

            <div className="reader-typo-group">
              <span className="reader-typo-label">纸面主题</span>
              <div className="reader-theme-row">
                {READER_THEMES.map(t => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => applyTheme(t.key)}
                    className={`reader-theme-chip ${readerTheme === t.key ? 'is-active' : ''}`}
                  >
                    <i style={{ background: t.swatch }} aria-hidden />
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="reader-typo-group">
              <span className="reader-typo-label">英文字体</span>
              <div className="reader-font-row">
                {READER_FONTS.map(f => (
                  <button
                    key={f.key}
                    type="button"
                    onClick={() => applyFont(f.key)}
                    className={`reader-font-btn ${readerFont === f.key ? 'is-active' : ''}`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="reader-typo-row">
              <span className="reader-typo-label">字号</span>
              <div className="stepper">
                <button type="button" onClick={() => stepFontSize(-1)} aria-label="缩小字号"><MinusIcon /></button>
                <span>{fontSize}px</span>
                <button type="button" onClick={() => stepFontSize(1)} aria-label="放大字号"><PlusIcon /></button>
              </div>
            </div>

            <div className="reader-typo-row">
              <span className="reader-typo-label">行距</span>
              <div className="stepper">
                <button type="button" onClick={() => stepLineHeight(-0.1)} aria-label="减小行距"><MinusIcon /></button>
                <span>{lineHeight.toFixed(1)}×</span>
                <button type="button" onClick={() => stepLineHeight(0.1)} aria-label="增大行距"><PlusIcon /></button>
              </div>
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* 共享查词面板（含 Gemini 上下文判义 + 加入 FSRS 复习） */}
      {dictTarget && <DictPanel target={dictTarget} onClose={() => setDictTarget(null)} />}

      {/* AI 长难句精析与笔记收藏抽屉 */}
      {sentenceTarget && (
        <SentenceAiSheet
          target={sentenceTarget}
          onClose={() => setSentenceTarget(null)}
        />
      )}

      {/* AI 本章高价值词提取面板 */}
      {vocabOpen && chapter && (
        <ChapterVocabSheet
          bookId={bookId}
          chapterTitle={chapter.title}
          chapterText={chapterFullText}
          onClose={() => setVocabOpen(false)}
        />
      )}
    </div>
  )
}
