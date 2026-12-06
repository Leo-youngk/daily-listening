export interface CaptionCue { start: number; end: number; text: string }

interface IntervalNode {
  cue: CaptionCue
  ordinal: number
  maxEnd: number
  left: IntervalNode | null
  right: IntervalNode | null
}

/** Static interval index. Original order, strict 100ms tolerance and rounding are preserved. */
export function alignCaptionTranslations(english: CaptionCue[], chinese: CaptionCue[]) {
  const sorted = chinese.map((cue, ordinal) => ({ cue, ordinal }))
    .filter(({ cue }) => !Number.isNaN(cue.start) && !Number.isNaN(cue.end))
    .sort((a, b) => a.cue.start - b.cue.start || a.ordinal - b.ordinal)
  function build(lo: number, hi: number): IntervalNode | null {
    if (lo >= hi) return null
    const mid = (lo + hi) >>> 1
    const left = build(lo, mid), right = build(mid + 1, hi)
    const entry = sorted[mid]
    return { ...entry, left, right, maxEnd: Math.max(entry.cue.end, left?.maxEnd ?? -Infinity, right?.maxEnd ?? -Infinity) }
  }
  const root = build(0, sorted.length)
  return english.map((cue, i) => {
    const lower = cue.start + 0.1, upper = cue.end - 0.1
    const hits: IntervalNode[] = []
    function visit(node: IntervalNode | null) {
      if (!node || node.maxEnd <= lower) return
      visit(node.left)
      if (node.cue.start >= upper) return
      if (node.cue.end > lower) hits.push(node)
      visit(node.right)
    }
    if (!Number.isNaN(lower) && !Number.isNaN(upper)) visit(root)
    hits.sort((a, b) => a.ordinal - b.ordinal)
    return {
      i, start: Number(cue.start.toFixed(2)), end: Number(cue.end.toFixed(2)), en: cue.text,
      zh: hits.map(hit => hit.cue.text).join('').replace(/\s+/g, ' ').trim(),
    }
  })
}
