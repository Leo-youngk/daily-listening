import { useEffect, useSyncExternalStore } from 'react'
import { db, CARDS_EVENT } from '../lib/db'
import type { CardChangeDelta, CardRecord } from '../lib/db'

/**
 * 全部卡片的内存快照。首次加载读入内存后，单条加词/标熟/复习走 O(1) 乐观增量补丁，
 * 避免每次交互全表扫描 IndexedDB（响应延迟从 ~50ms 压至 <1ms）。
 */
interface Snapshot {
  ready: boolean
  cards: Map<string, CardRecord>
}

let snapshot: Snapshot = { ready: false, cards: new Map() }
const listeners = new Set<() => void>()
let loading: Promise<void> | null = null

function emit() {
  listeners.forEach(listener => listener())
}

function reload() {
  loading = db.cards.toArray()
    .then(list => {
      snapshot = { ready: true, cards: new Map(list.map(card => [card.term, card])) }
    })
    .catch(error => {
      console.error('load cards failed', error)
      snapshot = { ready: true, cards: snapshot.cards }
    })
    .finally(() => {
      loading = null
      emit()
    })
}

function onCardsEvent(event: Event) {
  const delta = (event as CustomEvent<CardChangeDelta | undefined>).detail
  if (snapshot.ready && delta && delta.type === 'upsert') {
    const next = new Map(snapshot.cards)
    next.set(delta.card.term, delta.card)
    snapshot = { ready: true, cards: next }
    emit()
    return
  }
  if (snapshot.ready && delta && delta.type === 'delete') {
    if (!snapshot.cards.has(delta.term)) return
    const next = new Map(snapshot.cards)
    next.delete(delta.term)
    snapshot = { ready: true, cards: next }
    emit()
    return
  }
  reload()
}

if (typeof window !== 'undefined') {
  window.addEventListener(CARDS_EVENT, onCardsEvent)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useCards(): Snapshot {
  const value = useSyncExternalStore(subscribe, () => snapshot)
  useEffect(() => {
    if (!snapshot.ready && !loading) reload()
  }, [])
  return value
}
