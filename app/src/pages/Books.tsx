import { useDeferredValue, useMemo, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import { BookOpenIcon, BookmarkIcon, ChevronRightIcon, PlusIcon, Trash2Icon, UploadIcon } from 'lucide-react'
import { deleteBook, importBookFile, useBooks } from '../lib/books'
import { useSentenceNotes } from '../lib/notes'
import { navigate } from '../hooks/useHashRoute'
import type { BookRecord } from '../lib/db'
import IosSearchBar from '../components/ios/IosSearchBar'
import { IosActivityRing, IosLargeHeader, IosWidgetCard, IosWidgetGrid } from '../components/ios/IosWidgets'

function formatWordCount(count: number): string {
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)} 万词`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k 词`
  return `${count} 词`
}

function formatLabel(format: BookRecord['format']): string {
  if (format === 'epub') return 'EPUB'
  if (format === 'md') return 'Markdown'
  if (format === 'txt') return 'TXT'
  return '精选样书'
}

/** 出版物风格封面：有 EPUB 封面图时无缝呈现，无封面时使用优雅排印书封，绝不出现破图 */
function BookCover({ book, size = 'grid' }: { book: BookRecord; size?: 'hero' | 'grid' }) {
  const [imgFailed, setImgFailed] = useState(false)
  if (book.cover && !imgFailed) {
    return (
      <div className={`book-cover is-${size}`}>
        <img
          src={book.cover}
          alt={book.title}
          referrerPolicy="no-referrer"
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      </div>
    )
  }
  return (
    <div
      className={`book-cover book-cover-typo is-${size}`}
      style={{ backgroundColor: book.coverAccent }}
    >
      <span className="book-cover-spine" aria-hidden />
      <span className="book-cover-kicker">{formatLabel(book.format)}</span>
      <strong className="book-cover-title" lang="en">{book.title}</strong>
      <span className="book-cover-author" lang="en">{book.author}</span>
    </div>
  )
}

/**
 * 「阅读」Tab（Apple Books / iOS 18 书架 + Bento 小组件）：
 * iOS 大标题 · 搜索栏 · 阅读进度环 & AI 难句笔记双小组件 · 正在阅读主卡 · 多列书架
 */
export default function Books() {
  const { books, ready } = useBooks()
  const { notes } = useSentenceNotes()
  const inputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [keyword, setKeyword] = useState('')
  const deferredKeyword = useDeferredValue(keyword)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setImporting(true)
    setErrorMsg(null)
    setStatusMsg(null)
    try {
      let lastBook: BookRecord | null = null
      for (const file of Array.from(files)) {
        lastBook = await importBookFile(file)
      }
      if (lastBook) {
        setStatusMsg(`已导入《${lastBook.title}》（${lastBook.chapterCount} 章 · ${formatWordCount(lastBook.wordCount)}）`)
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '导入失败，请确认文件为有效 EPUB/TXT/Markdown')
    } finally {
      setImporting(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    void handleFiles(e.dataTransfer.files)
  }

  const q = deferredKeyword.trim().toLowerCase()
  const featured = books[0] ?? null
  const shelfBooks = useMemo(() => {
    if (!q) return books
    return books.filter(b =>
      b.title.toLowerCase().includes(q)
      || b.author.toLowerCase().includes(q)
      || b.format.toLowerCase().includes(q))
  }, [books, q])

  const avgProgress = books.length
    ? Math.round(books.reduce((sum, b) => sum + b.progressPct, 0) / books.length)
    : 0
  const totalChapters = books.reduce((sum, b) => sum + b.chapterCount, 0)

  return (
    <div
      className={`page books-page tab-top ${dragging ? 'is-dragging' : ''}`}
      onDragOver={e => { e.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".epub,.txt,.md,.markdown,application/epub+zip,text/plain,text/markdown"
        multiple
        hidden
        onChange={e => { void handleFiles(e.target.files) }}
      />

      <IosLargeHeader
        title="阅读"
        action={
          <button
            type="button"
            className="ios-tint-btn"
            disabled={importing}
            onClick={() => inputRef.current?.click()}
          >
            <PlusIcon />
            <span>{importing ? '解析中…' : '导入书籍'}</span>
          </button>
        }
      />

      <IosSearchBar
        value={keyword}
        onChange={setKeyword}
        placeholder="搜索书名或作者"
        ariaLabel="搜索书名或作者"
      />

      {statusMsg && (
        <p className="books-banner is-ok mt-3" role="status">{statusMsg}</p>
      )}
      {errorMsg && (
        <p className="books-banner is-err mt-3" role="alert">{errorMsg}</p>
      )}

      {/* iOS Bento 阅读与笔记小组件 */}
      {!q && (
        <IosWidgetGrid className="mt-3 mb-4">
          <IosWidgetCard
            onClick={featured ? () => navigate(`/book/${encodeURIComponent(featured.id)}`) : () => inputRef.current?.click()}
            ariaLabel="查看当前阅读进度"
          >
            <div className="ios-widget-ring-row">
              <IosActivityRing
                progress={(featured ? featured.progressPct : avgProgress) / 100}
                size={48}
                strokeWidth={5}
                centerText={`${featured ? featured.progressPct : avgProgress}%`}
                accent="#0A84FF"
              />
              <div className="min-w-0 flex-1">
                <span className="ios-widget-kicker">阅读进度</span>
                <strong className="ios-widget-val tabular-nums">{books.length} <small>本书</small></strong>
                <span className="ios-widget-sub tabular-nums">共 {totalChapters} 章节</span>
              </div>
            </div>
          </IosWidgetCard>

          <IosWidgetCard
            onClick={() => navigate('/words', { seg: 'notes' })}
            ariaLabel="打开 AI 难句与阅读笔记"
          >
            <div className="ios-widget-head">
              <span className="ios-widget-icon is-rose"><BookmarkIcon /></span>
              <span className="ios-widget-kicker">AI 难句本</span>
              <ChevronRightIcon className="ios-widget-chevron" aria-hidden />
            </div>
            <strong className="ios-widget-val tabular-nums">{notes.length} <small>条笔记</small></strong>
            <span className="ios-widget-sub">长难句拆解与收藏</span>
          </IosWidgetCard>
        </IosWidgetGrid>
      )}

      {/* 视觉主锚点：正在阅读 */}
      {ready && featured && !q && (
        <section className="book-hero" aria-label="正在阅读">
          <button
            type="button"
            className="book-hero-card"
            onClick={() => navigate(`/book/${encodeURIComponent(featured.id)}`)}
          >
            <BookCover book={featured} size="hero" />
            <div className="book-hero-body">
              <p className="book-hero-kicker">
                {featured.progressPct > 0 ? '继续阅读' : '开始精读'}
                <span aria-hidden> · </span>
                <span>{formatLabel(featured.format)}</span>
              </p>
              <h2 className="book-hero-title" lang="en">{featured.title}</h2>
              <p className="book-hero-author" lang="en">{featured.author}</p>
              <p className="book-hero-meta">
                <span>第 {featured.currentChapter + 1} / {featured.chapterCount} 章</span>
                <span aria-hidden>·</span>
                <span>{formatWordCount(featured.wordCount)}</span>
                <span aria-hidden>·</span>
                <span className="tabular-nums">{featured.progressPct}%</span>
              </p>
              <div className="book-hero-progress" aria-hidden>
                <span style={{ width: `${Math.max(featured.progressPct, featured.progressPct > 0 ? 4 : 0)}%` }} />
              </div>
              <span className="book-hero-cta">
                <BookOpenIcon className="w-4 h-4" />
                {featured.progressPct > 0 ? '继续阅读' : '立即阅读'}
              </span>
            </div>
          </button>
        </section>
      )}

      {/* 藏书书架 */}
      <section className="books-shelf-section" aria-label="全部书籍">
        <div className="books-section-head">
          <h2>{q ? '匹配书籍' : '书架'}</h2>
          <span className="tabular-nums">{ready ? `${shelfBooks.length} 本` : ''}</span>
        </div>

        {!ready ? (
          <div className="books-grid" aria-busy>
            {[0, 1, 2, 3].map(i => (
              <div key={i} className="book-tile-skeleton">
                <div className="skeleton aspect-[3/4] rounded-xl" />
                <div className="skeleton h-4 w-4/5 rounded mt-2.5" />
                <div className="skeleton h-3 w-1/2 rounded mt-1.5" />
              </div>
            ))}
          </div>
        ) : shelfBooks.length === 0 ? (
          <div className="books-empty">
            <UploadIcon className="w-7 h-7 text-[var(--color-sub)]" />
            <p className="text-sm font-medium text-[var(--color-ink)]">还没有导入英文书籍</p>
            <p className="text-xs text-[var(--color-sub)]">支持 EPUB 电子书、TXT 与 Markdown，导入后即可点击查词与 AI 拆解难句</p>
            <button type="button" className="pill-button is-small mt-2" onClick={() => inputRef.current?.click()}>
              选择文件导入
            </button>
          </div>
        ) : (
          <div className="books-grid">
            {shelfBooks.map(book => {
              const confirming = confirmDeleteId === book.id
              return (
                <article key={book.id} className="book-tile">
                  <button
                    type="button"
                    className="book-tile-open"
                    onClick={() => navigate(`/book/${encodeURIComponent(book.id)}`)}
                  >
                    <BookCover book={book} size="grid" />
                    <div className="book-tile-progress" aria-hidden>
                      <span style={{ width: `${book.progressPct}%` }} />
                    </div>
                    <h3 className="book-tile-title" lang="en">{book.title}</h3>
                    <p className="book-tile-meta">
                      <span className="truncate">{book.author}</span>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums shrink-0">{book.progressPct}%</span>
                    </p>
                  </button>
                  <div className="book-tile-actions">
                    <span className="book-tile-fmt">{formatLabel(book.format)} · {book.chapterCount} 章</span>
                    {confirming ? (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="text-xs font-semibold text-[var(--destructive)]"
                          onClick={() => {
                            void deleteBook(book.id)
                            setConfirmDeleteId(null)
                          }}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="text-xs text-[var(--color-sub)]"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="book-tile-del"
                        aria-label={`删除《${book.title}》`}
                        onClick={() => setConfirmDeleteId(book.id)}
                      >
                        <Trash2Icon className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <p className="books-drop-hint">
        支持拖入或导入本地 .epub / .txt / .md 文件，解析在后台线程运行，数据保存在本机。
      </p>
    </div>
  )
}
