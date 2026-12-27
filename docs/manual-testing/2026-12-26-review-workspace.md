# Review workspace checks

## Automated checks

- Chromium with synthetic API responses passed the long filename, independent scrolling, selected row visibility, zoomed drawing, cancelled navigation and 390-pixel width checks.
- The native worker browser fixture failed during import with HTTP 503 worker_isolation_unavailable. The host lacks bubblewrap and the local analysis runtime.
- The disposable Docker browser suite passed all six scenarios with isolated workers. These exercise review and render persistence after restart, partial revocation, withdrawal, batch upload and review, interrupted upload recovery and the synthetic layout.
- The two-pass review flow passed UI tests for confirming faces without a profile, then assigning an existing model by searching the registry. The browser wizard passed the confirm, later assign, and reopen path with synthetic image crops.
- The crop-review and face-review API tests passed (20 tests). Server, UI, and browser TypeScript checks passed; lint passed.
- Complete zero-face analysis is projected as auto-confirmed in the face queue, without a crop review write; incomplete analysis stays in Ready. Focused backend and UI checks passed on 27 December. The live archive and later scene processing have not been checked with this change.
- The grouping permission and face-pair screen passed focused server and UI tests on 27 December with synthetic images. Pair labels require current grouping permission and confirmed crops, remain separate from model names, and stop being accepted after revocation or a crop dismissal. Comparisons deliver only a rendered crop through a grouping-checked media route; changing the submission filter resets the permission form. Automatic identity matching is still disabled pending a permitted archive sample, evaluation thresholds and a cleared local model.
- An additional temporary SQLite fixture with 15,369 authorized rows and just one prepared match at the end returned that match on the first Ready page.

## Visual inspection

Viewed a 1280 × 760 Chromium screenshot with the repository astronaut fixture and synthetic metadata. The image, crop overlay, tools and scrollable thumbnails fit side by side. Shared folder prefixes made truncated rows difficult to distinguish, so the list now displays the basename with the full path in its tooltip and accessible name. A UI test verifies that behavior.

## Manual checks pending

Use a temporary studio with authorized synthetic photographs.

- Check keyboard focus, filename tooltips and scrolling with both portrait and landscape photos. Verify the full list and tools remain reachable at high browser zoom.
- Open a partially prepared large batch. Compare Ready, Awaiting analysis and Needs attention against the batch outcomes. Confirm that an eligible paused job only resumes on request in Review.
- Save a crop and a full-image exclusion decision, then revisit each in Reviewed.
- On a disposable build, confirm faces across several images, dismiss a false positive, then switch to Assign models and assign only the intended faces. Verify the confirmed and unassigned queue counts, save/reopen behavior, and that skipped images remain available.
- On a disposable build, confirm complete zero-face images appear as auto-confirmed in Reviewed and are absent from Ready; inspect a missed face and verify it can still be added manually. Confirm the stored image remains available for later scene analysis.
- On a disposable build, record grouping permission for a test submission, confirm two faces, open Compare faces, label Same person / Different people / Unsure, and verify the next comparison appears. Revoke permission or dismiss a face and verify the old pair cannot be answered again. Check cross-image comparisons and the Find another pair control.
- Test a touch device and a narrow window with the collection filters expanded.
- Operator acceptance on the original archive is pending. No live media is required for automated checks.
