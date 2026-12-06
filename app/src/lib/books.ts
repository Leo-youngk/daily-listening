/**
 * 书籍库管理：Web Worker 零阻塞导入 + IndexedDB 按章按需读取 + 下一章零延迟预取 + 内置精选公版英文读物。
 */
import { useEffect, useSyncExternalStore } from 'react'
import { db, BOOKS_EVENT, notifyBooks } from './db'
import type { BookChapterRecord, BookRecord } from './db'
import type { ParsedBookResult } from './book-parser.worker'

const COVER_ACCENTS = [
  '#2D3A3A',
  '#4A2E35',
  '#2C3E50',
  '#3B3A2E',
  '#3D2C4A',
  '#264653',
]

const SAMPLE_SEEDED_KEY = 'dtl.books.seeded.v1'

const SAMPLE_BOOKS: { book: Omit<BookRecord, 'addedAt' | 'updatedAt'>; chapters: Omit<BookChapterRecord, 'bookId'>[] }[] = [
  {
    book: {
      id: 'sample-gift-of-the-magi',
      title: 'The Gift of the Magi',
      author: 'O. Henry',
      format: 'sample',
      coverAccent: '#4A2E35',
      chapterCount: 2,
      wordCount: 920,
      currentChapter: 0,
      chapterProgress: 0,
      progressPct: 0,
    },
    chapters: [
      {
        index: 0,
        title: 'Part I · One Dollar and Eighty-Seven Cents',
        wordCount: 470,
        paragraphs: [
          'One dollar and eighty-seven cents. That was all. And sixty cents of it was in pennies. Pennies saved one and two at a time by bulldozing the grocer and the vegetable man and the butcher until one’s cheeks burned with the silent imputation of parsimony that such close dealing implied.',
          'Three times Della counted it. One dollar and eighty-seven cents. And the next day would be Christmas. There was clearly nothing to do but flop down on the shabby little couch and howl. So Della did it. Which instigates the moral reflection that life is made up of sobs, sniffles, and smiles, with sniffles predominating.',
          'While the mistress of the home is gradually subsiding from the first stage to the second, take a look at the home. A furnished flat at $8 per week. It did not exactly beggar description, but it certainly had that word on the lookout for the mendicancy squad.',
          'In the vestibule below was a letter-box into which no letter would go, and an electric button from which no mortal finger could coax a ring. Also appertaining thereunto was a card bearing the name "Mr. James Dillingham Young." The "Dillingham" had been flung to the breeze during a former period of prosperity when its possessor was being paid $30 per week.',
          'Della finished her cry and attended to her cheeks with the powder rag. She stood by the window and looked out dully at a gray cat walking a gray fence in a gray backyard. Tomorrow would be Christmas Day, and she had only $1.87 with which to buy Jim a present.',
          'Now, there were two possessions of the James Dillingham Youngs in which they both took a mighty pride. One was Jim’s gold watch that had been his father’s and his grandfather’s. The other was Della’s hair. Had the Queen of Sheba lived in the flat across the airshaft, Della would have let her hair hang out the window some day to dry just to depreciate Her Majesty’s jewels and gifts.',
        ],
      },
      {
        index: 1,
        title: 'Part II · The Platinum Fob Chain',
        wordCount: 450,
        paragraphs: [
          'Suddenly she whirled from the window and stood before the glass. Her eyes were shining brilliantly, but her face had lost its color within twenty seconds. Rapidly she pulled down her hair and let it fall to its full length.',
          'So now Della’s beautiful hair fell about her, rippling and shining like a cascade of brown waters. It reached below her knee and made itself almost a garment for her. And then she did it up again nervously and quickly. Once she faltered for a minute and stood still while a tear or two splashed on the worn red carpet.',
          'On went her old brown jacket; on went her old brown hat. With a whirl of skirts and with the brilliant sparkle still in her eyes, she fluttered out the door and down the stairs to the street. Where she stopped the sign read: "Mme. Sofronie. Hair Goods of All Kinds."',
          'For two hours she ransacked the stores for Jim’s present. She found it at last. It surely had been made for Jim and no one else. It was a platinum fob chain simple and chaste in design, properly proclaiming its value by substance alone and not by meretricious ornamentation—as all good things should do.',
          'The magi, as you know, were wise men—wonderfully wise men—who brought gifts to the Babe in the manger. They invented the art of giving Christmas presents. Being wise, their gifts were no doubt wise ones, possibly bearing the privilege of exchange in case of duplication.',
          'And here I have lamely related to you the uneventful chronicle of two foolish children in a flat who most unwisely sacrificed for each other the greatest treasures of their house. But in a last word to the wise of these days let it be said that of all who give gifts these two were the wisest. Everywhere they are wisest. They are the magi.',
        ],
      },
    ],
  },
  {
    book: {
      id: 'sample-on-learning',
      title: 'How to Read Deeply in a Noisy Age',
      author: 'Editorial Anthology',
      format: 'sample',
      coverAccent: '#2D3A3A',
      chapterCount: 2,
      wordCount: 740,
      currentChapter: 0,
      chapterProgress: 0,
      progressPct: 0,
    },
    chapters: [
      {
        index: 0,
        title: 'Chapter 01 · The Architecture of Attention',
        wordCount: 380,
        paragraphs: [
          'Deep reading is not an innate biological reflex; rather, it is a deliberate cognitive circuit forged through patience, silence, and sustained curiosity. Whenever we surrender an unbroken half-hour to a challenging English essay, the brain stitches together syntax, nuance, memory, and emotional resonance in a way that fragmented scrolling can never replicate.',
          'Most language learners assume that encountering an unfamiliar word signals a failure of preparation. In reality, friction is precisely where durable acquisition begins. When you meet a word like "ubiquitous" or "ephemeral" inside a vivid argument—and pause just long enough to unravel how the clause leans on it—your memory anchors the concept to an entire scene rather than an isolated flashcard.',
          'Modern digital interfaces frequently sabotage this delicate cadence. Pop-ups, cramped sidebars, and relentless notifications splinter comprehension before an idea has time to settle. A thoughtful reading environment should step back like clean archival paper: generous margins, unhurried typography, and assistance that appears only when summoned.',
          'Consider how differently a complex sentence behaves once you isolate its structural backbone. Beneath nested modifiers, participial phrases, and ironic parentheticals, nearly every eloquent English sentence rests on a simple, decisive verb. Learning to spot that verb transforms intimidation into pleasure.',
        ],
      },
      {
        index: 1,
        title: 'Chapter 02 · Closing the Listening and Reading Loop',
        wordCount: 360,
        paragraphs: [
          'Hearing a word spoken by a podcast host activates one neural pathway; seeing that same expression woven into literary prose activates another. When both experiences feed into a single spaced-repetition schedule, vocabulary stops feeling like homework and starts behaving like a living instrument.',
          'Notice how idiomatic expressions—such as "bear the brunt," "slip through the cracks," or "take something at face value"—rarely yield their real flavor to literal word-by-word translation. Collecting the entire sentence alongside a brief personal note preserves both rhythm and register.',
          'Over weeks of alternating twenty minutes of podcast listening with a few pages of unhurried reading, a quiet threshold arrives. You stop mentally translating clause by clause and begin anticipating where the author’s thought is heading next. That moment of effortless fluency is the true reward of daily practice.',
        ],
      },
    ],
  },
]

interface BooksSnapshot {
  ready: boolean
  books: BookRecord[]
}

let snapshot: BooksSnapshot = { ready: false, books: [] }
const listeners = new Set<() => void>()
let loading: Promise<void> | null = null
const chapterCache = new Map<string, BookChapterRecord>()

function emit() {
  listeners.forEach(fn => fn())
}

async function ensureSampleBooks() {
  try {
    if (localStorage.getItem(SAMPLE_SEEDED_KEY)) return
    const existing = await db.books.count()
    if (existing === 0) {
      const now = Date.now()
      await db.transaction('rw', db.books, db.bookChapters, async () => {
        for (let i = 0; i < SAMPLE_BOOKS.length; i++) {
          const item = SAMPLE_BOOKS[i]
          await db.books.put({
            ...item.book,
            addedAt: now - i * 1000,
            updatedAt: now - i * 1000,
          })
          await db.bookChapters.bulkPut(
            item.chapters.map(ch => ({ ...ch, bookId: item.book.id })),
          )
        }
      })
    }
    localStorage.setItem(SAMPLE_SEEDED_KEY, '1')
  } catch {
    // Ignore storage quota or private mode issues
  }
}

function reload() {
  loading = ensureSampleBooks()
    .then(() => db.books.orderBy('updatedAt').reverse().toArray())
    .then(list => {
      snapshot = { ready: true, books: list }
    })
    .catch(err => {
      console.error('load books failed', err)
      snapshot = { ready: true, books: snapshot.books }
    })
    .finally(() => {
      loading = null
      emit()
    })
}

if (typeof window !== 'undefined') {
  window.addEventListener(BOOKS_EVENT, () => {
    chapterCache.clear()
    reload()
  })
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useBooks(): BooksSnapshot {
  const value = useSyncExternalStore(subscribe, () => snapshot)
  useEffect(() => {
    if (!snapshot.ready && !loading) reload()
  }, [])
  return value
}

let workerInstance: Worker | null = null
let jobSeq = 0

function getParserWorker(): Worker {
  if (!workerInstance) {
    workerInstance = new Worker(new URL('./book-parser.worker.ts', import.meta.url), { type: 'module' })
  }
  return workerInstance
}

/** Off-main-thread Web Worker 解析并写入 IndexedDB，返回新书记录 */
export async function importBookFile(file: File): Promise<BookRecord> {
  const lower = file.name.toLowerCase()
  if (!lower.endsWith('.epub') && !lower.endsWith('.txt') && !lower.endsWith('.md') && !lower.endsWith('.markdown')) {
    throw new Error('目前支持 EPUB 电子书以及 TXT / Markdown 文本文件')
  }
  const buffer = await file.arrayBuffer()
  const worker = getParserWorker()
  const id = ++jobSeq

  const parsed = await new Promise<ParsedBookResult>((resolve, reject) => {
    const onMsg = (event: MessageEvent<{ id: number; ok: boolean; result?: ParsedBookResult; error?: string }>) => {
      if (event.data.id !== id) return
      worker.removeEventListener('message', onMsg)
      worker.removeEventListener('error', onErr)
      if (event.data.ok && event.data.result) resolve(event.data.result)
      else reject(new Error(event.data.error || '书籍解析失败'))
    }
    const onErr = (err: ErrorEvent) => {
      worker.removeEventListener('message', onMsg)
      worker.removeEventListener('error', onErr)
      reject(new Error(err.message || '解析进程出错'))
    }
    worker.addEventListener('message', onMsg)
    worker.addEventListener('error', onErr)
    worker.postMessage({ id, name: file.name, buffer }, [buffer])
  })

  const now = Date.now()
  const bookId = `book-${now}-${Math.random().toString(36).slice(2, 7)}`
  const accent = COVER_ACCENTS[Math.abs(parsed.title.length + now) % COVER_ACCENTS.length]

  const record: BookRecord = {
    id: bookId,
    title: parsed.title,
    author: parsed.author,
    format: parsed.format,
    cover: parsed.cover,
    coverAccent: accent,
    chapterCount: parsed.chapters.length,
    wordCount: parsed.wordCount,
    currentChapter: 0,
    chapterProgress: 0,
    progressPct: 0,
    addedAt: now,
    updatedAt: now,
  }

  const chapterRecords: BookChapterRecord[] = parsed.chapters.map((ch, idx) => ({
    bookId,
    index: idx,
    title: ch.title,
    paragraphs: ch.paragraphs,
    wordCount: ch.wordCount,
  }))

  await db.transaction('rw', db.books, db.bookChapters, async () => {
    await db.books.put(record)
    await db.bookChapters.bulkPut(chapterRecords)
  })

  snapshot = { ready: true, books: [record, ...snapshot.books] }
  emit()
  notifyBooks()
  if (chapterRecords[0]) chapterCache.set(`${bookId}:0`, chapterRecords[0])
  return record
}

export async function getBook(bookId: string): Promise<BookRecord | undefined> {
  return db.books.get(bookId)
}

export async function loadChapter(bookId: string, index: number): Promise<BookChapterRecord | undefined> {
  const key = `${bookId}:${index}`
  const hit = chapterCache.get(key)
  if (hit) return hit
  const ch = await db.bookChapters.get([bookId, index])
  if (ch) {
    chapterCache.set(key, ch)
    if (chapterCache.size > 24) {
      const oldest = chapterCache.keys().next().value
      if (oldest) chapterCache.delete(oldest)
    }
  }
  return ch
}

export function prefetchChapter(bookId: string, index: number): void {
  const key = `${bookId}:${index}`
  if (chapterCache.has(key) || index < 0) return
  void loadChapter(bookId, index)
}

export async function loadBookToc(bookId: string): Promise<{ index: number; title: string; wordCount: number }[]> {
  const chapters = await db.bookChapters.where('bookId').equals(bookId).sortBy('index')
  return chapters.map(ch => ({ index: ch.index, title: ch.title, wordCount: ch.wordCount }))
}

export async function updateBookProgress(
  bookId: string,
  currentChapter: number,
  chapterProgress: number,
  chapterCount: number,
): Promise<void> {
  chapterCount = Number.isFinite(chapterCount) ? Math.max(0, Math.trunc(chapterCount)) : 0
  currentChapter = Number.isFinite(currentChapter) ? Math.max(0, Math.min(Math.trunc(currentChapter), Math.max(0, chapterCount - 1))) : 0
  const clamped = Number.isFinite(chapterProgress) ? Math.max(0, Math.min(1, chapterProgress)) : 0
  const progressPct = chapterCount > 0
    ? Math.min(100, Math.round(((currentChapter + clamped) / chapterCount) * 100))
    : 0
  const now = Date.now()
  await db.books.update(bookId, {
    currentChapter,
    chapterProgress: clamped,
    progressPct,
    updatedAt: now,
  })
  snapshot = {
    ready: true,
    books: snapshot.books
      .map(b => (b.id === bookId ? { ...b, currentChapter, chapterProgress: clamped, progressPct, updatedAt: now } : b))
      .sort((a, b) => b.updatedAt - a.updatedAt),
  }
  emit()
}

export async function deleteBook(bookId: string): Promise<void> {
  await db.transaction('rw', db.books, db.bookChapters, async () => {
    await db.books.delete(bookId)
    await db.bookChapters.where('bookId').equals(bookId).delete()
  })
  snapshot = { ready: true, books: snapshot.books.filter(b => b.id !== bookId) }
  emit()
  notifyBooks()
}
