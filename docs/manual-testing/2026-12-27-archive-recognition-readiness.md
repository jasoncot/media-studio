# Archive recognition readiness — 2026-12-27

## Current deployment checks

Inspected the existing `media-studio` Compose project and its
`media-studio_studio-data` volume. No container replacement, database migration,
image reprocessing, or model assignment changes were performed.

- The service is healthy and reports available preparation, face detection,
  rendering, person detection, and segmentation workers.
- The archive analysis job is interrupted at its 3,600,000 ms processing budget.
  It has 552 completed work items and 18,727 queued items.
- Its worker fingerprint differs from the current deployment. The existing
  retry/continue API requires an identical fingerprint. Do not modify that
  fingerprint or its saved checkpoints to force a continuation.
- There are 526 entries with saved crop reviews and 144 model assignments in
  the latest crop revisions. These are counts of records, not distinct people.
- There were no grouping grants or pair-review answers at inspection time.

## Authorized action performed

The operator explicitly confirmed that permission covers studio-wide face
matching for this archive and authorized use of this deployment. Recorded that
confirmation through the existing submission grouping-grant API. The API
reported 19,279 granted images. No grant was inferred from a model label.

The authenticated next-pair API subsequently returned HTTP 200 with a pair.
The operator can open **Compare faces** and label pairs as **Same person**,
**Different people**, or **Unsure**. Pair answers remain separate from identity
assignments. Visual inspection of the browser previews remains pending.

## Implementation status

The branch `archive-face-recognition` adds a pure matching decision module.
It uses cosine similarity with a caller-supplied evaluation policy, abstains
on close competing groups, and excludes provisional, ineligible, or low-quality
references. Conflicting reviewed group labels cannot yield an automatic match.
It validates embedding dimensions, finite values, model digests and policy
ranges. This module is not connected to production jobs or membership writes.

A separate evaluation module measures false associations among matches, missed
matches among known identities, and the fraction sent to manual review. It
reports these measures overall and by example category, rejects direct
query/reference overlap, and binds the report digest to the inputs and tested
thresholds. An empty denominator is reported as unknown, not zero error. These
are descriptive measurements; the module does not certify representativeness,
exclude near-duplicate frames automatically, or enable production automation.

An evaluation digest in this pure module is metadata, not proof that an
evaluation passed. The future policy-admission layer must load a verified
evaluation record; accepting an arbitrary digest from a caller would not be
sufficient to enable production automation.

Pending before the requested feedback loop can run:

- Select and verify the recognition model, including weight terms and training
  provenance; add contained embedding extraction and independent quality measures.
- Evaluate representative authorized examples and measure match errors and
  abstention rates. Pair availability alone is not a completed evaluation.
- Add persistent anonymous groups, reviewed-reference admission, corrections,
  and permission/revision invalidation.
- Connect resumable recognition backfill to existing detections, preserving
  human crop decisions and model assignments.
- Verify an archive copy before enabling automation. Finishing the remaining
  original detection job is a separate operation from recognition backfill.

Automatic matching remains unavailable. No production recognition threshold
has been selected or enabled, and no recognition weights have been provisioned.

## Verification

- Server Vitest suite: 66 files, 464 tests passed, including 15 matching and
  evaluation tests.
- Server typecheck and lint passed.
- Independent review of this pure-core slice found no important issues.
- Live recognition accuracy, throughput, backfill, and browser preview checks
  remain pending. Synthetic tests do not establish archive matching accuracy.
