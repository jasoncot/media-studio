# Review workspace checks

## Automated checks

- Chromium with synthetic API responses passed the long filename, independent scrolling, selected row visibility, zoomed drawing, cancelled navigation and 390-pixel width checks.
- The native worker browser fixture failed during import with HTTP 503 worker_isolation_unavailable. The host lacks bubblewrap and the local analysis runtime.
- The disposable Docker browser suite passed all six scenarios with isolated workers. These exercise review and render persistence after restart, partial revocation, withdrawal, batch upload and review, interrupted upload recovery and the synthetic layout.
- An additional temporary SQLite fixture with 15,369 authorized rows and just one prepared match at the end returned that match on the first Ready page.

## Visual inspection

Viewed a 1280 × 760 Chromium screenshot with the repository astronaut fixture and synthetic metadata. The image, crop overlay, tools and scrollable thumbnails fit side by side. Shared folder prefixes made truncated rows difficult to distinguish, so the list now displays the basename with the full path in its tooltip and accessible name. A UI test verifies that behavior.

## Manual checks pending

Use a temporary studio with authorized synthetic photographs.

- Check keyboard focus, filename tooltips and scrolling with both portrait and landscape photos. Verify the full list and tools remain reachable at high browser zoom.
- Open a partially prepared large batch. Compare Ready, Awaiting analysis and Needs attention against the batch outcomes. Confirm that an eligible paused job only resumes on request in Review.
- Save a crop and a full-image exclusion decision, then revisit each in Reviewed.
- Test a touch device and a narrow window with the collection filters expanded.
- Operator acceptance on the original archive is pending. No live media is required for automated checks.
