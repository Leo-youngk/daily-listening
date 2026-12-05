import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { BookOpenIcon, ChevronRightIcon, HeadphonesIcon, Trash2Icon } from 'lucide-react'
import { useCards } from '../hooks/useCards'
import { useStudySummary } from '../hooks/useStudySummary'
import { navigate } from '../hooks/useHashRoute'
import { formatInterval, isMastered } from '../lib/srs'
import { loadWordbook } from '../lib/wordbook'
import type { BookWord } from '../lib/wordbook'
import type { CardRecord } from '../lib/db'
import { deleteSentenceNote, useSentenceNotes } from '../lib/notes'
import Segmented from '../components/Segmented'
import IosSearchBar from '../components/ios/IosSearchBar'
import { IosLargeHeader } from '../components/ios/IosWidgets'
import { createWordBrowse } from '../lib/word-browse'

type Segment = 'learning' | 'mastered' | 'notes' | 'lookup' | 'book'
const SEGMENTS: [Segment, string][] = [
  ['learning', '学习中'],
  ['mastered', '已掌握'],
  ['notes', '难句'],
  ['lookup', '词表外'],
  ['book', '词表'],
]
const PAGE = 60

function dueLabel(card: CardRecord, now: number): string {
  if (card.status === 'known') return '已标熟'
  if (isMastered(card)) return '已掌握'
  if (card.due <= now) return '待复习'
  return `${formatInterval(card.due - now)}后`
}

/** 顶部概况卡：已掌握 / 学习中 / 未学（色点对应进度条）+ 今天的背词入口 + 按真实比例画的进度条 */
function Summary({ total }: { total: number }) {
  const s = useStudySummary()
  const untouched = Math.max(0, total - s.mastered - s.learning)
  // 有进度就至少露出一点，否则几个词在 5000 多词里看不见
  const pct = (n: number) => (total && n > 0 ? Math.max(1, Math.min(100, (n / total) * 100)) : 0)
  const allDone = s.ready && s.due === 0 && s.fresh === 0

  return (
    <section className="card words-summary" aria-label={`六级词表进度，共 ${total || '–'} 词`}>
      <div className="words-summary-top">
        <div className="words-stat"><strong>{s.ready ? s.mastered : '–'}</strong><span><i className="is-mastered" />已掌握</span></div>
        <div className="words-stat"><strong>{s.ready ? s.learning : '–'}</strong><span><i className="is-learning" />学习中</span></div>
        <div className="words-stat"><strong>{total && s.ready ? untouched : '–'}</strong><span><i />未学</span></div>
        {allDone ? (
          <span className="pill-button is-soft is-static">今天背完了</span>
        ) : (
          <button className="pill-button" onClick={() => navigate('/review')} disabled={!s.ready}>
            {s.due > 0 ? `复习 ${s.due}` : `学新词 ${s.fresh}`}
          </button>
        )}
      </div>
      <div className="words-meter" aria-hidden>
        <span className="is-mastered" style={{ width: `${pct(s.mastered)}%` }} />
        <span className="is-learning" style={{ width: `${pct(s.learning)}%` }} />
      </div>
    </section>
  )
}

export default function Words({ query }: { query?: URLSearchParams }) {
  const { cards, ready } = useCards()
  const { notes, ready: notesReady } = useSentenceNotes()
  const [segment, setSegment] = useState<Segment>(
    SEGMENTS.some(([key]) => key === query?.get('seg')) ? (query?.get('seg') as Segment) : 'learning',
  )
  const [book, setBook] = useState<BookWord[]>([])
  const [limit, setLimit] = useState(PAGE)
  const [keyword, setKeyword] = useState('')
  const deferredKeyword = useDeferredValue(keyword)
  const [expandedNoteId, setExpandedNoteId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const next = query?.get('seg')
    if (SEGMENTS.some(([key]) => key === next)) setSegment(next as Segment)
  }, [query])

  useEffect(() => {
    loadWordbook().then(setBook).catch(() => setError('词表加载失败，请检查网络'))
  }, [])

  const now = Date.now()
  const q = deferredKeyword.trim().toLowerCase()

  const rows = useMemo(() => {
    if (segment === 'notes') return []
    let list: { term: string; meaning: string; card?: CardRecord }[]
    if (segment === 'book') {
      list = book.map(w => ({ term: w.word, meaning: w.zh, card: cards.get(w.word) }))
    } else {
      const picked = [...cards.values()].filter(c =>
        segment === 'learning' ? c.status === 'learning' && !isMastered(c)
          : segment === 'mastered' ? isMastered(c)
            : !c.inBook)
      picked.sort((a, b) => (segment === 'learning' ? a.due - b.due : b.updatedAt - a.updatedAt))
      list = picked.map(c => ({ term: c.term, meaning: c.meaning, card: c }))
    }
    return q ? list.filter(r => r.term.toLowerCase().includes(q) || r.meaning.includes(q)) : list
  }, [segment, book, cards, q])

  const filteredNotes = useMemo(() => {
    if (segment !== 'notes') return []
    if (!q) return notes
    return notes.filter(n =>
      n.sentence.toLowerCase().includes(q)
      || n.translation.toLowerCase().includes(q)
      || n.sourceTitle.toLowerCase().includes(q)
      || n.backbone.toLowerCase().includes(q)
      || n.nuance.toLowerCase().includes(q))
  }, [segment, notes, q])

  const openWord = (term: string) => {
    const label = SEGMENTS.find(([key]) => key === segment)![1]
    const round = createWordBrowse(rows.map(row => row.term), keyword.trim() ? `搜索 · ${label}` : label, `/words?seg=${segment}`)
    navigate(`/word/${encodeURIComponent(term)}`, { browse: round.id }, { source: `word:${term}` })
  }

  return (
    <div className="page words-page tab-top">
      <IosLargeHeader title="单词" />

      <Summary total={book.length} />

      <IosSearchBar
        className="mt-3"
        value={keyword}
        onChange={v => { setKeyword(v); setLimit(PAGE) }}
        placeholder={segment === 'notes' ? '搜索收藏的难句、译文或书名' : '搜索单词或释义'}
        ariaLabel={segment === 'notes' ? '搜索难句笔记' : '搜索单词或释义'}
      />

      <Segmented
        className="words-segments is-wide"
        value={segment}
        options={SEGMENTS}
        label="单词分组"
        onChange={key => { setSegment(key); setLimit(PAGE) }}
      />

      {error && segment !== 'notes' && <p className="page-status">{error}</p>}

      {segment === 'notes' ? (
        notesReady && filteredNotes.length === 0 ? (
          <p className="page-status">
            {q ? '没有匹配的难句笔记' : '在英文书阅读器或播客字幕中点击句子旁的「析」，用 AI 拆解后即可收藏到这里'}
          </p>
        ) : (
          <div className="notes-list">
            {filteredNotes.map(note => {
              const noteId = note.id ?? -1
              const open = expandedNoteId === noteId
              const hasBreakdown = Boolean(note.backbone || note.clauses.length || note.nuance || note.keyPhrases.length)
              return (
                <article key={note.id ?? `${note.sourceId}-${note.createdAt}`} className="note-card">
                  <div className="note-card-head">
                    <button
                      type="button"
                      className="note-card-source"
                      onClick={() => navigate(note.sourceType === 'book'
                        ? `/book/${encodeURIComponent(note.sourceId)}`
                        : `/talk/${encodeURIComponent(note.sourceId)}`)}
                    >
                      {note.sourceType === 'book' ? <BookOpenIcon /> : <HeadphonesIcon />}
                      <span>{note.sourceTitle}</span>
                      {note.chapterIndex !== undefined && <small>· 第 {note.chapterIndex + 1} 章</small>}
                    </button>
                    {note.id !== undefined && (
                      <button
                        type="button"
                        className="note-card-del"
                        onClick={() => void deleteSentenceNote(note.id!)}
                        aria-label="删除这条难句笔记"
                      >
                        <Trash2Icon />
                      </button>
                    )}
                  </div>
                  <p lang="en" className="note-card-en" onClick={() => setExpandedNoteId(open ? null : noteId)}>
                    {note.sentence}
                  </p>
                  {note.translation && <p className="note-card-zh">{note.translation}</p>}
                  {note.userNote && <p className="reader-note-self">我的批注：{note.userNote}</p>}
                  {hasBreakdown && (
                    <div className="note-card-detail">
                      <button
                        type="button"
                        className="note-card-toggle"
                        onClick={() => setExpandedNoteId(open ? null : noteId)}
                      >
                        {open ? '收起语法拆解' : '查看语法拆解与亮点表达'}
                      </button>
                      {open && (
                        <div className="note-card-grammar">
                          {note.backbone && <p>主干：{note.backbone}</p>}
                          {note.clauses.length > 0 && (
                            <ul className="note-card-phrases">
                              {note.clauses.map((c, idx) => (
                                <li key={`${c.part}-${idx}`}>
                                  <strong>[{c.role}] {c.part}</strong>
                                  <span>{c.explain}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                          {note.nuance && <p style={{ marginTop: 8 }}>{note.nuance}</p>}
                          {note.keyPhrases.length > 0 && (
                            <ul className="note-card-phrases">
                              {note.keyPhrases.map(p => (
                                <li key={p.phrase}>
                                  <strong>{p.phrase}</strong>
                                  <span>{p.meaning}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )
      ) : (
        <>
          {ready && rows.length === 0 && !error && (
            <p className="page-status">
              {keyword ? '没有匹配的单词'
                : segment === 'lookup' ? '查词加入的词组、六级词表以外的词会出现在这里'
                  : segment === 'mastered' ? '复习间隔超过 21 天的词会出现在这里' : '这里还没有单词'}
            </p>
          )}

          <ul className="words-list" hidden={rows.length === 0}>
            {rows.slice(0, limit).map(row => {
              const state = row.card ? dueLabel(row.card, now) : '未学'
              return (
                <li key={row.term}>
                  <button onClick={() => openWord(row.term)} className="words-row" data-motion-source={`word:${row.term}`}>
                    <span className="words-term">{row.term}</span>
                    <span className="words-meaning">{row.meaning}</span>
                    <span className={`words-state ${state === '待复习' ? 'is-due' : ''}`}>{state}</span>
                    <ChevronRightIcon className="words-chevron" aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
          {rows.length > limit && (
            <button className="list-more" onClick={() => setLimit(n => n + PAGE)}>
              再显示 {Math.min(PAGE, rows.length - limit)} 个（共 {rows.length}）
            </button>
          )}
        </>
      )}
    </div>
  )
}
