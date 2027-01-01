# Combined recovery validation (2027-01-01)

Runtime build source: `2ad8742f2319ca3457ef41909c5f2c1b3b9678b4` (remote restored to a fresh checkout after the cloud executor restarted). Verification above this commit only adds this report, not runtime changes.

- `npm ci`, dictionary generation (720,996 entries), data validation (210 episodes, 29,036 cues, zero errors/warnings), typecheck, lint, build, sync_dist and Pages Functions compilation completed.
- Fresh restored source Vitest: **55 files / 340 tests passed**. Prior combination run observed a timing-dependent failure in the existing untouched podcast-caption-client concurrency test (peak 2 versus expected 3); its isolated rerun and full rerun passed. That earlier temporary log was lost when the computer restarted. No test was relaxed or removed; fresh restored verification again passed 340/340.
- Two mobile viewport browser runs passed the assertions below. The official IFrame responses and directory/podcast metadata in this test are controlled fixtures. Real 18-second elapsed-time watchdog, manual touch interactions, explicit user recovery and actual independent local audio record import were exercised. Flags marked false below indicate scenarios exercised exclusively in the other viewport (not a failed assertion). No uncaught page errors. Not a proof of physical iPhone or actual upstream audio playback.

```jsonl
{"viewport": [390, 844], "initialEarlyClicks": 0, "onReadyPlayCalls": 1, "blockedNoRetry": true, "manualPlayCalls": 2, "error153": true, "retry": true, "staleIgnored": true, "transcriptHost": {"x": 16, "y": 64, "width": 358, "height": 201.375}, "sameIframeAcrossViews": true, "reopenedMiniPlayerOnTap": true, "watchdogRealElapsedAndRecovery": true, "hiddenNoAutomaticResume": true, "partiallyOffscreenBlocked": false, "publisherHintNoAutomaticIdentityMatch": true, "explicitIndependentRssImport": true, "pageerrors": []}
{"viewport": [844, 390], "initialEarlyClicks": 0, "onReadyPlayCalls": 1, "blockedNoRetry": true, "manualPlayCalls": 2, "error153": true, "retry": true, "staleIgnored": true, "transcriptHost": {"x": 182, "y": 49, "width": 480, "height": 270}, "sameIframeAcrossViews": true, "reopenedMiniPlayerOnTap": true, "watchdogRealElapsedAndRecovery": false, "hiddenNoAutomaticResume": false, "partiallyOffscreenBlocked": true, "publisherHintNoAutomaticIdentityMatch": false, "explicitIndependentRssImport": false, "pageerrors": []}
```

## Genuine official control of the candidate

A single additional candidate check served the actual new static frontend in an isolated browser, used the real production search API, and attempted the legitimate official YouTube iframe. External media traffic was not altered. The genuine script did not become ready within the app timeout in this run. The distinct script-load recovery state appeared, with official link, publisher directory and local diagnostic. No official player events or video samples were obtained, so this is neither proof of buffering recovery against upstream nor a new successful audio test.

```json
{"id": "J7DzL2_Na80", "network": [], "samples": [], "imported": true, "candidateJs": "/assets/index-Bt-y0-2k.js", "searchHttp": 200, "warning": "YouTube 播放器加载超时，请检查网络后重试\n\n重新加载播放器\n在 YouTube 打开\n查找发布方播客音频\n复制诊断", "events": [], "watchdog": false, "maxTime": null}
```

The earlier ten genuine production video tests and direct watch-page control established actual cloud media access failure (HTTP403 HTML/no CORS in the additional passive header control). The precise remote issuer and physical iPhone behavior remain unverified. No upstream restrictions were bypassed.

## Deployment artifacts

- Pages-only deployment ZIP: 41,864,919 bytes; SHA256 `22895ec4f0fc2016c82a755db7741a2e7e66e784b67d8ac6092fcf9cb94a2130`; ZIP CRC verified; 11,395 static files, compiled functions bundle and routing/config. It is built from the runtime source identified above.
- Back-end source, Cloudflare bindings, engine Worker and data migration are unchanged. The compiled Pages Functions bundle is compatible with the existing configuration; do not clear or replace production bindings.

```
d87eae3ce85b03b502c7dceed56bd7e6c55a0a6cd8402f330785e931266db279  _worker.bundle
132a082b53b17a9dc7f39539be2362cf947c3ffd9841ccfdd0105f1279c7c1e6  _routes.json
05771aa20bb6a2c89ab92163b73e4afcbd67c414a729bccd1b332540fc140577  functions-config.json
b63734a526fb2fdfb006cfbc8032d431193935ce8434b80dc8ea8b0c2d45a297  repo/app/dist/index.html
810d09c19ec07c9a4ab7862e95b13ae43671644a3ed790397efa0a28f9c37b6f  repo/app/dist/sw.js
```
