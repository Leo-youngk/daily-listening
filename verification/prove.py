"""Machine-checked obligations for bounded JS binary search and interval/Range algebra.

This verifies the stated mathematical models, not the compiler, browser, DNS or AI.
Actual TypeScript implementations are connected to these models by property tests.
"""
import json
from z3 import And, Array, ForAll, If, Implies, Int, IntSort, Not, Real, RealSort, Solver, unsat

proved = []
def prove(name, assumptions, claim):
    solver = Solver()
    solver.set(timeout=15000)
    solver.add(*assumptions, Not(claim))
    result = solver.check()
    if result != unsat:
        raise AssertionError(f'{name}: {result}; {solver.model() if str(result) == "sat" else solver.reason_unknown()}')
    proved.append(name)

# Model of wordAt/sentenceAt's binary-search core; half-open unknown interval [lo, hi+1).
n, lo, hi, answer, i, j = [Int(name) for name in ('n', 'lo', 'hi', 'answer', 'i', 'j')]
a, t = Array('starts', IntSort(), RealSort()), Real('time')
ordered = ForAll([i, j], Implies(And(0 <= i, i < j, j < n), a[i] <= a[j]))
def invariant(left, right, found):
    return And(0 <= left, left <= right + 1, right + 1 <= n,
        found == If(left == 0, 0, left - 1),
        ForAll(i, Implies(And(0 <= i, i < left), a[i] <= t)),
        ForAll(i, Implies(And(right < i, i < n), a[i] > t)))
domain = [n > 0, n <= 1000000, ordered]
prove('binary.initial-invariant', domain, invariant(0, n - 1, 0))
mid = (lo + hi) / 2
loop = domain + [invariant(lo, hi, answer), lo <= hi]
prove('binary.midpoint-bounds-and-no-signed-overflow', loop, And(lo <= mid, mid <= hi, lo + hi < 2**31))
prove('binary.lower-branch-preserves-invariant', loop + [a[mid] <= t], invariant(mid + 1, hi, mid))
prove('binary.upper-branch-preserves-invariant', loop + [a[mid] > t], invariant(lo, mid - 1, answer))
prove('binary.lower-branch-strictly-decreases-variant', loop, And(hi - mid >= 0, hi - mid < hi - lo + 1))
prove('binary.upper-branch-strictly-decreases-variant', loop, And(mid - lo >= 0, mid - lo < hi - lo + 1))
exit_state = domain + [invariant(lo, hi, answer), lo > hi]
prove('binary.exit-partitions-all-indices', exit_state, And(lo == hi + 1,
    ForAll(i, Implies(And(0 <= i, i < n), (a[i] <= t) == (i < lo)))))
prove('binary.exit-answer-is-clamped-last-start', exit_state, And(answer >= 0, answer < n,
    answer == If(lo == 0, 0, lo - 1)))

# An interval query uses exactly start < upper && end > lower (the same float
# additions are performed first in old and new TS). Tree construction guarantees
# maxEnd >= each descendant.end and right descendants.start >= node.start.
start, end, lower, upper, maximum, node_start = [Real(name) for name in ('start', 'end', 'lower', 'upper', 'maximum', 'node_start')]
match = And(start < upper, end > lower)
prove('interval.maxEnd-pruning-cannot-discard-a-hit', [end <= maximum, maximum <= lower], Not(match))
prove('interval.start-pruning-cannot-discard-a-right-hit', [start >= node_start, node_start >= upper], Not(match))

# Closed inclusive HTTP byte ranges on a positive safe-integer object size.
size, first, last, suffix = [Int(name) for name in ('size', 'first', 'last', 'suffix')]
clamped_last = If(last < size, last, size - 1)
prove('range.explicit-is-bounded-and-nonempty', [0 < size, 0 <= first, first < size, last >= first],
      And(0 <= first, first <= clamped_last, clamped_last < size, 1 <= clamped_last - first + 1, clamped_last - first + 1 <= size))
suffix_start = If(size - suffix > 0, size - suffix, 0)
prove('range.suffix-is-bounded-and-nonempty', [size > 0, suffix > 0], And(0 <= suffix_start, suffix_start < size))
stored, offset = Int('stored'), Int('offset')
partial_end = If(clamped_last < offset + stored - 1, clamped_last, offset + stored - 1)
prove('range.partial-guard-prevents-empty-stream', [size > 0, 0 <= offset, stored > 0, first >= offset, first < size, first < offset + stored, last >= first],
      And(first <= partial_end, partial_end < size, partial_end < offset + stored))

print(json.dumps({'status': 'proved', 'obligations': proved, 'count': len(proved)}, indent=2))
