interface Cue {
  start: number
  end: number
  en: string
}

export interface CaptionCoverage {
  state: 'complete' | 'partial' | 'unverified'
  firstCueSec: number
  lastCueSec: number
  contiguousEndSec: number
  mediaDurationSec: number | null
  /** Approximate coverage used only to compare alternatives from the same episode. */
  coveredSec: number
}

export function assessCaptionCoverage(rows: readonly Cue[], duration: number): CaptionCoverage {
  const mediaDurationSec = Number.isFinite(duration) && duration > 0 ? duration : null
  const limit = mediaDurationSec ?? Infinity
  // Long gaps cannot prove silent audio, so avoid caching an apparently truncated source.
  // Time-based tolerances let normal opening/closing silence pass without padding cue times.
  const gapTolerance = Math.min(90, Math.max(3, limit * 0.035))
  const cues = rows.filter(c => c.en.trim() && Number.isFinite(c.start) && c.start >= 0 && c.start < limit
    && Number.isFinite(c.end) && c.end >= c.start).slice().sort((a, b) => a.start - b.start)
  const firstCueSec = cues[0]?.start ?? 0
  let lastCueSec = 0
  let contiguousEndSec = 0
  let coveredSec = 0
  let previousStart = firstCueSec
  let largestGap = firstCueSec
  let isContiguous = firstCueSec <= gapTolerance
  for (const cue of cues) {
    // Some panels end a cue at the next timestamp (or video end) even across very long
    // gaps. A few words cannot substantiate a multi-minute range.
    const estimate = Math.min(90, Math.max(8, cue.en.trim().split(/\s+/).length / 1.5 + 6))
    const safeEnd = Math.min(limit, cue.start + estimate, Math.max(cue.end, cue.start + 0.5))
    const gap = Math.max(0, cue.start - lastCueSec)
    if (gap > gapTolerance) isContiguous = false
    largestGap = Math.max(largestGap, gap)
    coveredSec += Math.max(0, safeEnd - Math.max(previousStart, lastCueSec))
    lastCueSec = Math.max(lastCueSec, safeEnd)
    if (isContiguous) contiguousEndSec = lastCueSec
    previousStart = cue.start
  }
  if (!cues.length || !mediaDurationSec) {
    return { state: 'unverified', firstCueSec, lastCueSec, contiguousEndSec, mediaDurationSec, coveredSec }
  }
  largestGap = Math.max(largestGap, mediaDurationSec - lastCueSec)
  return {
    state: largestGap <= gapTolerance ? 'complete' : 'partial',
    firstCueSec, lastCueSec, contiguousEndSec, mediaDurationSec, coveredSec,
  }
}

export function compareCaptionCoverage(a: CaptionCoverage, b: CaptionCoverage): number {
  return Number(a.state === 'complete') - Number(b.state === 'complete')
    || a.contiguousEndSec - b.contiguousEndSec
    || a.coveredSec - b.coveredSec
    || a.lastCueSec - b.lastCueSec
}
