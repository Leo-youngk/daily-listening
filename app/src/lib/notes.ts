/**
 * 难句与阅读笔记持久化存储（IndexedDB notes 表），带内存快照与实时同步钩子。
 */
import { useEffect, useSyncExternalStore } from 'react'
import { db, NOTES_EVENT, notifyNotes } from './db'
import type { SentenceNoteRecord } from './db'

interface NotesSnapshot {
  ready: boolean
  notes: SentenceNoteRecord[]
}

let snapshot: NotesSnapshot = { ready: false, notes: [] }
const listeners = new Set<() => void>()
let loading: Promise<void> | null = null

function emit() {
  listeners.forEach(fn => fn())
}

function reload() {
  if (typeof indexedDB === 'undefined') {
    snapshot = { ready: true, notes: [] }
    emit()
    return
  }
  loading = db.notes.orderBy('createdAt').reverse().toArray()
    .then(list => {
      snapshot = { ready: true, notes: list }
    })
    .catch(err => {
      console.error('load notes failed', err)
      snapshot = { ready: true, notes: snapshot.notes }
    })
    .finally(() => {
      loading = null
      emit()
    })
}

if (typeof window !== 'undefined') {
  window.addEventListener(NOTES_EVENT, reload)
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useSentenceNotes(): NotesSnapshot {
  const val = useSyncExternalStore(subscribe, () => snapshot)
  useEffect(() => {
    if (!snapshot.ready && !loading) reload()
  }, [])
  return val
}

export async function saveSentenceNote(
  input: Omit<SentenceNoteRecord, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<number> {
  const now = Date.now()
  // Check duplicate by exact sentence + sourceId
  const existing = await db.notes
    .where('sourceId')
    .equals(input.sourceId)
    .filter(n => n.sentence.trim() === input.sentence.trim())
    .first()

  if (existing?.id !== undefined) {
    const updated: SentenceNoteRecord = {
      ...existing,
      ...input,
      updatedAt: now,
    }
    await db.notes.put(updated)
    snapshot = {
      ready: true,
      notes: snapshot.notes.map(n => (n.id === existing.id ? updated : n)),
    }
    emit()
    notifyNotes()
    return existing.id
  }

  const record: SentenceNoteRecord = {
    ...input,
    createdAt: now,
    updatedAt: now,
  }
  const id = await db.notes.add(record)
  const saved: SentenceNoteRecord = { ...record, id: Number(id) }
  snapshot = { ready: true, notes: [saved, ...snapshot.notes] }
  emit()
  notifyNotes()
  return Number(id)
}

export async function deleteSentenceNote(id: number): Promise<void> {
  await db.notes.delete(id)
  snapshot = { ready: true, notes: snapshot.notes.filter(n => n.id !== id) }
  emit()
  notifyNotes()
}
