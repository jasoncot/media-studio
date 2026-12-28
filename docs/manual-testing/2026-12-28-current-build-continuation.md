# Continuing an old analysis with the current build

An interrupted analysis whose runtime fingerprint differs from the current build
still rejects ordinary Retry/Continue. The new explicit operator action is
**Continue remaining with current build**. It is available after the mismatch is
reported in batch management or the image-review progress bar.

The action creates a continuation child under the current verified runtime. Only
unfinished work items are carried forward. Completed, failed, and skipped entries
are excluded. Old runtime stage checkpoints are not reused across fingerprints;
the new child starts those unfinished images with an empty stage checkpoint.
Original job data, fingerprints, per-runtime charges, and completed image results
remain stored. Current purpose grants are checked for every carried entry, and
all required worker capabilities must be available before admission.

The original job remains interrupted for audit. One child per parent and stable
idempotency keys prevent parallel duplicate continuations. Subsequent same-build
continuations use the existing behavior, including the batch page's continuation
while that page is open. This does not silently upgrade jobs on service startup.

The readiness inspection on 2026-12-27 found 552 completed images and 18,727 queued
items in the interrupted archive job. Those are historical inspection counts;
no live continuation has been performed during this implementation.

Automated checks verify required capability failure before admission, explicit
runtime selection, pending-only selection, fresh child checkpoints, preserved
parent checkpoints/completed runs, stable replay, and the operator UI/API route.
Manual check pending after deploying an evaluated build:

1. Open the interrupted batch and attempt Continue/Resume.
2. On a runtime mismatch, choose **Continue remaining with current build**.
3. Verify the child uses the current runtime and starts with unfinished images.
4. Verify previously reviewed crops and model assignments remain available.
