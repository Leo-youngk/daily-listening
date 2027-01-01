# YouTube playback recovery and publisher audio discovery

## Evidence and scope

Baseline: b0c829e23088cec83e89258a6d06e55543eaaa16. The previously deployed application successfully searched/imported ten separate public MIT OpenCourseWare lectures, received ten genuine official IFrame onReady events and ten BUFFERING states, but all ten media clocks stayed at zero. A direct official YouTube watch-page control on the same browser network also stayed at zero. A separate passive DevTools header observation on the official watch page recorded five media responses with HTTP 403, text/html and no Access-Control-Allow-Origin; four missing-origin CORS failures and one ORB failure. These observations establish the cloud-environment media delivery failure, not the precise issuer of the 403, and not the cause of a physical iPhone's failure.

This patch improves application behavior under a stalled media connection. It cannot bypass or repair YouTube's external delivery restrictions. It does not add a downloader, rehosting, proxy service, audio extraction, account access, or background playback.

## Client changes

- A local per-iframe lifecycle watchdog measures official getCurrentTime and differentiates unstarted/cued from persistently buffering or not advancing after 18 seconds. A positive documented state alone is not proof of advancing media. Explicit pause/seek, end, retry, hidden page and switched/unmounted player reset the applicable attempt. Actual media-clock advancement clears the warning.
- All programmatically requested playback must be in the foreground with more than half the player geometrically visible. A hidden or fully scrolled-away player pauses; pending attempts do not resume silently after backgrounding. The official native playback button remains available. On short landscape layouts, when custom controls have scrolled the player away, a return-to-video action guides the user rather than secretly starting it.
- Recovery card appears outside the video: retry the same official iframe, open the genuine YouTube watch URL, optionally search for the creator's published podcast, and copy a minimal local diagnostic snapshot. No automatic uploads, signed playback URLs, account identifiers or audio content are included. Timeout is a measured condition, not a fabricated official error code.
- Reuse the existing podcast directory/RSS path from both YouTube results and the current imported video's recovery card. The search uses video title/channel as a hint only. Results are explicitly unverified and may be a different episode or edit; the user must select a concrete episode. It receives its own source, caption and playback state, never substitutes a video's audio. The user can also paste an authorized publisher RSS/audio link. This integrates the two original files from agent branch 9b4ad1a11cd931ac5b5f5e31560553e67d06ba96, then extends the shared sheet with the optional explicit initial hint.

## Official references

- https://developers.google.com/youtube/iframe_api_reference
- https://developers.google.com/youtube/terms/required-minimum-functionality
- https://developers.google.com/youtube/terms/developer-policies
- https://webkit.org/blog/6784/new-video-policies-for-ios/
- https://support.google.com/youtube/answer/10232409?co=GENIE.Platform%3DiOS&hl=en

Browser tests use the real built interface with a controlled IFrame-protocol fixture and synthetic directory/feed metadata. They exercise actual touch controls and local episode storage, no remote write/caption job and no media download. This is not real audio or hardware iPhone acceptance. A physical device test should compare the same public video at the official YouTube watch page, Daily Listening in Safari, and the installed PWA on the same network. Authorized podcast audio is a separate source, not a hidden workaround.
