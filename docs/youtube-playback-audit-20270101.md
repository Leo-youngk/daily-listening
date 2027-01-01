# YouTube import/playback regression (2027-01-01)

Baseline: production Pages deployment 7849ae85-43d8-43f6-ad45-fc9499fcb542, source main fb64758b1056ec6ab64a15bf54a5a94ed06738ce; background engine unchanged.

## Reproduction and fix

* Public search returned 20 results for a public spoken-video query, including the expected video ID. This verifies metadata search, not playback.
* Browser audit of production static JS/CSS (390×844 touch simulation, isolated fake official-IFrame protocol): selecting search result routed correctly. Clicking Play before readiness made zero playVideo calls; notification of readiness still made zero; second click produced one. Search import set audioUrl to empty intentionally, because YouTube uses its own IFrame API, never the audio/ASR path.
* PlayerProvider now retains a one-shot pending play intent tied to the selected video ID, consumes only on a matching bridge, handles both readiness ordering cases, and ignores stale callbacks. Explicit pause cancels the pending request. Mini-player reopen reissues the user-requested playback. Leaving the player still unmounts the iframe as before; actual background/locked-screen playback is not promised.
* onAutoplayBlocked leaves the native embedded player available and explains the required direct gesture. Native error codes distinguish invalid video, HTML5 error, deleted/private, embedding disabled and missing client identification (153); the 153 error is not disguised as a network problem. Errors permit explicit retry or the official watch URL. Origin is passed to the IFrame API; the site's existing strict-origin-when-cross-origin header remains unchanged.
* Playback and transcript views keep the same visible official player. The old 96×54 transcript player was below the documented 200×200 minimum. The layout now maintains at least 200px height and permits scrolling on short landscape viewports.

Reference: https://developers.google.com/youtube/iframe_api_reference

## Validation

- npm ci, lint, typecheck, pinned general dictionary build, data validator (210 episodes / 29,036 cues, 0 errors/warnings), full Vitest (54 files, 328 passed), build, sync_dist, Pages Functions compile. Seven new unit cases cover intent/late registration/order/cancel/blocked/retry/error distinctions.
- Chromium 158 touch browser acceptance via scripts/smoke-youtube-playback.py: actual UI import, early click, blocked event, manual retry, error 153 source link, replacement iframe, stale callback, switching to transcript, mini-player reopen. At 390×844 iframe dimensions 358×201.375; at 844×390 dimensions 480×270. Both runs passed all assertions; no page errors.
- The browser test serves the built files and a controlled IFrame/search fixture; all upstream writes and media downloads are blocked. It is not evidence of true live YouTube audio or physical iPhone playback. YouTube availability, embed permission and network restrictions remain outside the app's control. There was no production log evidence identifying the specific device/video failure. Real iPhone validation should use an embeddable spoken video on a network that can reach YouTube.
- No source extraction, proxy workaround, new external API, database migration, background-engine change, or production data change.
