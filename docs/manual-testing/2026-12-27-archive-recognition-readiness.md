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

## Offline embedding backfill added after the initial readiness check

The branch now includes persistent embeddings and groups, with migration 16.
Existing accepted model labels supply reviewed references; unlabeled appearances
receive singleton anonymous groups. Saving a crop correction, ending grouping
permission, or withdrawing a submission deletes the affected embeddings and
memberships. Reads additionally verify current permission and review state.

An optional SFace evaluation candidate and isolated worker operation have been
added. The worker redetects exactly one face within the selected permitted crop,
aligns its landmarks, and returns a 128-value embedding and independent quality
measurements. Missing or ambiguous faces return a review outcome. Existing
runtime directories and the live deployment have not been changed.

After provisioning a separate runtime with `--recognition-evaluation`, building
and staging the matching worker package, the new command is:

```sh
node scripts/backfill-recognition.mjs --archive-copy --limit 100
```

Set `STUDIO_MEDIA_DATA_DIRECTORY` to a consistent, recovered archive copy and
`STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY` to the separate evaluation runtime.
The normal studio identity, admin-secret, and worker-runtime configuration is
also required. Run under the same Linux/systemd containment prerequisites as
the existing isolated evaluation commands. The command acquires exclusive
database ownership, refuses active work and pending cleanup, and reports counts
without outputting embeddings or private file names. It skips already stored
current embeddings on subsequent runs. Detection jobs interrupted without active
workers may remain in the copy; queued jobs must be settled before evaluation.

Abstentions are also recorded against their current crop basis and model, so
uncertain faces do not repeatedly consume the batch limit. Crop corrections or
permission changes invalidate those saved outcomes. If an image has exhausted
its processing budget, a failed admission settles the newly created evaluation
job, avoiding a queued job that blocks later commands.

This command extracts evaluation references. Quality thresholds, automatic
memberships, group correction UI, and the original detection job's continuation
across runtime versions remain pending. Real model inference and this command's
end-to-end archive execution have not yet been performed.

## Verification

- Server Vitest suite: 66 files, 464 tests passed, including 15 matching and
  evaluation tests.
- Server typecheck and lint passed.
- Independent review of this pure-core slice found no important issues.
- Live recognition accuracy, throughput, backfill, and browser preview checks
  remain pending. Synthetic tests do not establish archive matching accuracy.

Latest verification for the persistent store and worker integration: 69 server
test files / 475 tests passed; 17 Python tests passed. Server typecheck passed.
The review found two restart issues; both are covered by regression tests and
fixed. Full inference with the optional model and archive-copy execution remain
pending. The live deployment still uses its existing build and schema.
