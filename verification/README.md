# Performance, regression properties and invariant audit

Baseline: `38bfc0d04e8dbce1cf3bb610a60a3dbab057d7d7`. No features, corpus, icons, existing regression tests or build tools were intentionally removed. This audit identifies the contracts listed below; it is not a claim to have discovered every possible invariant of a browser application or its external services.

## What the four goals actually achieved

| Goal | Evidence and limit |
|---|---|
| 100× faster | The warm dictionary entry-selection CPU path is **522×** faster on the repository's real `public/dict/co.json` (1,087 entries): 1,000 clicks take 189.17 ms → 0.362 ms. This excludes download, UI rendering and model latency. Subtitle alignment is 4.05× at 569 synthetic rows, 13.09× at 10,000 and 41.00× at 30,000. No whole-app 100× claim. |
| Delete half the code without losing features | **Not met for the whole repository.** The local server shrinks 1,266 → 150 lines (88.2%), backend runtime 3,551 → 2,480 (30.2%), all runtime 17,174 → 16,124 (6.1%). Added tests and executable proofs are counted in the whole-source total in `source-size.json`; no minification, asset deletion or hidden exclusion of test code. Deleting another half without feature loss has not been demonstrated. |
| Turn past bugs into properties | Original **177 regression tests retained**, plus **46 named properties/counterexample checks**, total **223 tests**. The historical mapping below states what each property covers; browser rendering and live provider availability still need integration checks. Eight targeted reintroduced defects are caught by the generated predicates. This is not a claim that all historical scenarios have complete generated UI coverage. |
| Prove invariants or find counterexamples | **13 Z3 proof obligations**, 44 generated positive contracts, two executable negative contracts, plus concrete defects fixed below. Formal proofs cover the stated algebraic models; property tests connect those models to the TypeScript implementation. The browser, network and AI are outside the proof boundary. |

## Reproduction

From the repository root:

```sh
npm ci
npm run typecheck
npm test
npm run test:properties
npm run benchmark
python -m pip install -r verification/requirements.txt
python verification/prove.py
python verification/measure_source.py
```

Replay a failure with its printed seed/path and exactly one selected property:

```sh
FC_SEED=20261206 FC_PATH='0:0:0' npm run test --workspace=app -- -t 'P01 '
```

`FC_RUNS` changes the default 250 runs; heavier/lighter properties explicitly specify their budgets. `benchmark.json` records five-run medians after warm-up, Node version and fixtures. Output equivalence is checked before timing; results vary by machine. The 569-row alignment benchmark uses synthetic cues with the reported video's row count, not the video's copyrighted transcript. The dictionary benchmark uses the actual checked-in shard.

`python verification/mutations.py` temporarily introduces eight defects one at a time, requires the selected generated predicate to fail with an assertion, and restores the source in `finally`. Run it on a clean checkout without another build/edit process. It verifies targeted sensitivity, not a repository-wide mutation score.

## Formal boundary and proof argument

`prove.py` rejects `sat`, `unknown` and solver timeout. It checks:

- Binary search initialization, midpoint bounds/no signed overflow, both branch invariants, a strictly decreasing nonnegative variant, exit partition and final index. Assumptions: nonempty finite nondecreasing start times, finite query time, at most 1,000,000 rows. Empty inputs and the sentence-overlap rollback are checked separately by P05. Word lookup returns −1 before the first word; sentence lookup clamps to the first sentence.
- Interval pruning: no descendant with `end <= subtree.maxEnd <= lower` can overlap; no right descendant with `start >= node.start >= upper` can overlap. Construction recursively sets maxEnd to the maximum child/cue end and orders by start. Induction over the finite balanced tree gives completeness; ordinal sorting restores original Chinese cue order. Both algorithms compute the same IEEE-754 tolerance boundaries before comparison; P01 checks actual implementation equivalence, including unordered/nested/reversed intervals.
- Inclusive HTTP ranges and suffixes are nonempty and bounded after clamping. A partial cache may only serve bytes actually stored. P11/P12 exercise the actual parser, stream and HEAD responses.

These are machine-checked mathematical obligations, not a mechanized proof of JavaScript compilation, React scheduling, the entire TypeScript program, Unicode normalization or external subtitle accuracy. P06 gives a minimized counterexample when sortedness is dropped: word times `[1,2,0,1]` at time `0` return −1 instead of the linear last-match index 1.

## Concrete counterexamples and fixes

| Old assumption | Counterexample | Result |
|---|---|---|
| Private IP checks survive URL normalization | `http://[::ffff:127.0.0.1]` canonicalizes to `[::ffff:7f00:1]` | Decode mapped IPv6 hex words before IPv4 policy check; P07. |
| Validating the first URL validates a download | Public RSS/audio URL redirects to `http://127.0.0.1` | Manual redirect chain, validate each hop, cancel discarded bodies, five-hop cap; P09. |
| DNS trailing dots cannot change policy | `http://localhost.` | Strip the DNS root dot; P08. |
| Caller cancellation prevents requests | Already-aborted signal passed to `fetchJson` | Check before starting any fetch; P17. |
| A prefix and length identify a chapter | `'a'.repeat(120)+'A'` and the same prefix plus `'B'` | SHA-256 of complete text/title/limit/known words; P16/P32. Hash collision resistance remains a cryptographic assumption, not a proof of injectivity. |
| L2 expiry also expires L1 | Read the same AI item after 31 days without reloading | Carry expiry into the memory cache and check it on every hit; P32. |
| Sentence text alone identifies an explanation | Same sentence with a different surrounding paragraph/book | Include complete context/title in client and server cache identity; P39. |
| A chunk exists, so any range within that chunk is available | One byte cached, metadata says two bytes, request `bytes=1-` | Fall back to network; return correct 206 for valid HEAD; P12. |
| A blank translation is always the empty string | Refresh returns `' '` over existing Chinese | Preserve existing Chinese, indexed by `(start, English)`; P21. |
| Typed numeric input is always finite and in range | Negative chapter, `NaN`/infinite scroll ratio | Clamp chapters and reject nonfinite progress values at the persistence boundary; P43. |
| Edge cache counters impose an atomic quota | Limit 1, two simultaneous cache misses → both admitted | **Counterexample retained**, P37. The existing limiter is best effort; a strict global quota requires an atomic shared coordinator. No global quota guarantee is made. |

Node preview additionally checks resolved DNS addresses before every user-supplied RSS/audio redirect hop. Literal checks in a Worker do not prove the final DNS destination is public, and Node's separate lookup/fetch does not rule out DNS rebinding. This is a recorded boundary of the current network policy, not a proven universal SSRF guarantee.

A successful subtitle response also does not prove YouTube supplied every spoken word. The browser fallback's last-minute heuristic can accept a transcript with missing middle cues. Source availability, transcription accuracy and Chinese semantic accuracy require real provider checks. Properties verify shape, preservation, byte/time boundaries and state transitions, not semantic translation truth.

## Historical bug-to-property map

| Fix/history | Generated coverage | Retained scenario/integration coverage |
|---|---|---|
| Homepage click waits for transition snapshot (`f7ef08e`) | P41 list/player transitions | `app-navigation.test.ts` immediate click and no snapshot |
| Continuous word browsing, pagination, stale examples (`decc0f3`) | P27 random next/previous history walks; P45 reordered async replies; P13 identities | `word-flow.test.ts` pagination, failed/stale async responses, direct-entry back |
| Appearance/status bar/state loss (`f2f1e05`, `e323fc4`, `6bb45ca`, earlier status-bar fixes) | P40 theme/system event walks; P29 progress flush | `appearance.test.ts`, mobile browser validation |
| Transcript/scrubber response (`2b30551`) | P05 time lookup; P28 random drag/clock/cancel; P29 render isolation; P46 manual-scroll retention | `player-ui.test.ts`, `touch-action.test.ts`, `page-motion.test.ts` manual-follow/motion scenarios |
| Offline audio blocks playback / partial persistence (`33729a4`) | P10–P12 arbitrary byte/range/HEAD/partial data | `audio-download`, `offline-download`, `offline` tests for worker scheduling, deduplication, pin/delete and restart |
| Backup reading/audio loss (`dd9c5cc`) | P19 merge/idempotence; P20 binary audio/book round trip; P43 progress | `backup.test.ts`; real EPUB/Markdown import, scroll restoration and fresh-context restore |
| EPUB clean dependency / short chapters (`58a59e6`) | P36 generated EPUB spine permutations with short chapters | clean `npm ci`, production build, browser EPUB import |
| Provider lookup response shape (`97b2e78`) | P13 normalized identities; P30 no implicit AI call | `pages-ai.test.ts` real provider envelope variants and model fallback |
| Podcast search/feed/import (`78a7a16`, `ced0440`) | P33 directory ID/source preservation; P35 duration/enclosures; P41 navigation; P44 delayed import metadata | `podcast-search.test.ts`, `player-clock.test.ts`, real import/player test. Hydration UI timing is generated; this is not an exhaustive React scheduler model. |
| General dictionary + recognized-word meaning (`a97e6f8`, `1109c83`) | P14 fetch sharing/failure retry; P26 save-failure/reveal sequence; P30 no AI lookup | `general-dictionary`, `dict-retry`, `review-known`, SW cache-restart scenarios |
| Built-in Ling translation (`26b74fb`, `226cb4f`) | P04 identities; P15 missing-only batches/concurrency/progress; P25 local transcription fallback | `podcast-translation.test.ts`, provider response validation and no-frontend-key checks |
| YouTube subtitles/search (`df3d28c`) | P01–P03 alignment/IDs/full timeline; P21 refresh; P34 search dedup/JSON; P42 browser resource cleanup | `youtube-captions`, `youtube-search`, `youtube-refresh`, `youtube-browser`; real reported video import |
| Long translations/retries (`b4293f9`, `e9bf9c1`, `38bfc0d`) | P15 arbitrary missing subsets; P31 transient retry exactly once; P38 SSE UTF-8 boundaries | `podcast-caption-client`, `podcast-translation`: incomplete outputs, resume, permanent errors and token/timeout contracts |
| Runtime drift from duplicated implementations | P22 handler/preview equivalence; P23 streaming/Range; P24 cache operation model | same production handlers now used in preview; unknown API routes return 404 |
| Privacy and cache identities | P18 strips arbitrary extra metrics; P16/P32/P39 identity+TTL | existing `ui-metrics`, `sense-cache`, `storage` scenarios |

The complete 46-item catalog with paths is `property-catalog.json`. Some visual, dependency and external-service regressions are not pure value properties; their existing regression/integration checks are deliberately retained and marked in the table. None of those is labeled as formally proven.
