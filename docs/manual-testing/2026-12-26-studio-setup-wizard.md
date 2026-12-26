# US-100 Studio setup wizard

## Headless Chromium, 2026-12-26

The production UI bundle loaded at a simulated HTTP origin
`http://studio.test:8792/review/#/batches/new` with Playwright intercepting
requests. The page reported an insecure context and no crypto.randomUUID.
After entering a fixture credential and selecting a photographer, project
and test file, Start upload sent a submission POST with a UUID v4
idempotency key. The fixture deliberately returned an error at registration.
No private photos or live credentials were used.

The UI tests separately covered leaving the page during registration and
allocation. Neither case started transferring the file after unmount.

## Pending on the LAN

Use a second machine and the deployed host allowlist. Confirm an allowed
hostname works and an unlisted host is refused. Run an authorized ZIP through
upload, pause and resume, import, authorization, automatic continuation and
review. Record ZIP size, image counts, upload/import/analysis timings,
continuations and any operator feedback before accepting US-100.
