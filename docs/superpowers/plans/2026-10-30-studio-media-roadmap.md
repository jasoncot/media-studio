# Studio media delivery roadmap

**Planning baseline:** the approved [studio proposal](../../proposals/2026-10-30-studio-image-processing-proposal.md), [background similarity addendum](../../proposals/2026-10-30-studio-background-similarity-proposal.md), and [collection-grouping boundary](../../proposals/2026-10-30-studio-collection-grouping-boundary.md).

This roadmap splits the proposal into independently testable milestones. Milestones 1–3 implement the operator-only registry and resumable byte intake, with [foundation evidence](../../manual-testing/2026-10-30-studio-media-foundation.md) and [intake evidence](../../manual-testing/2026-10-30-studio-media-intake.md). Milestone 3 adds contained import, original storage and review metadata; [acceptance evidence](../../manual-testing/2026-10-31-studio-media-import.md) records synthetic checks. Milestone4 now has a technical detection/crop/exclusion review workflow and fixture evaluation, with [acceptance evidence](../../manual-testing/2026-11-01-studio-detection-review.md). Representative studio quality and later operating milestones remain pending.

## Engineering choices for review

- Introduce `studio-media-server/` beside `catalog-server/`, with its own package, lockfile, database, and data directory. Do not mount the catalog's volume or import catalog runtime modules.
- Follow the repository's existing TypeScript, Node 24, SQLite, and Vitest patterns. Introduce the React interface when there is a working intake/review workflow to expose.
- Start with an operator-only, loopback service for metadata registration. That is an internal development milestone, not a photographer-facing production portal.
- Build resumable byte intake and safe archive expansion as separate milestones, rather than treating registration as evidence that a ZIP has been uploaded or validated.
- Keep masks, crop analysis, scene comparisons, and artwork generation as versioned jobs. Keep the optional collection-grouping capability at its agreed architectural boundary.

The sibling package and operator-only first milestone are implementation choices proposed here. The studio isolation, 1 GB ZIP ceiling, mixed baseline submissions, separate scene scores, and studio-wide grouping scope come from the agreed proposal.

## Milestones and completion evidence

| Milestone | Working deliverable | Evidence required |
| --- | --- | --- |
| 1. Workspace and submission registry | A standalone operator API can register projects, photographers, and intended submissions in one studio's durable workspace | Workspace identity cannot be changed by pointing another studio at the volume; registration retries are idempotent; committed metadata survives restart; all metadata routes require authentication |
| 2. Resumable archive intake | A registered submission can receive at most 1,000,000,000 bytes and reach `bytes_verified`, awaiting ZIP inspection | Interrupt/resume, restart recovery, duplicate completion handling, one active upload per studio, staging quotas, authenticated access, and no direct archive downloads |
| 3. Safe expansion and review metadata | An archive becomes accounted-for entries and retained originals, with folder/manifest assignments, photographer credits, permission references, and explicit baseline roles | Traversal, links, duplicate paths, expansion/pixel/file limits, unsupported files, mixed baseline/source ZIPs, assignment conflicts, and recovery are exercised; no silent entry loss |
| 4. Detection and crop review | Evaluated face/person detection and segmentation produce reviewable crops and background exclusions | Representative authorized samples measure missed detections, crop acceptance, masking misses, throughput, and peak memory; reviewer edits survive reprocessing |
| 5. Background comparison | Separate correspondence and style results over approved background regions; optional declared baselines | Same-scene/different-style and different-scene/similar-style cases; little-background abstention; excluded people and mask shapes do not drive results; reference withdrawal clears affected results |
| 6. Artwork workflow | Grid mosaics, photomosaics, previews, and authorized exports | Every tile has a permitted source, reproducible settings, reuse limits, and dependency records; source withdrawal blocks affected hosted outputs |
| 7. Studio rollout and operation | Participant/contributor/reviewer/artist roles, deployment automation, backup/restore, retention, capacity reporting, and support procedures | Isolated deployments, encrypted storage/backups, authenticated HTTPS access, access-scoped counts, deletion-preserving restore, and measured workload limits are demonstrated |

Access and lifecycle work starts in the early milestones; milestone 7 is the final operating acceptance, not permission to leave those controls until the end. General studio intake starts only when the proposal's participant-purpose, access, withdrawal, and restore requirements have been demonstrated. Early tests use synthetic fixtures or material explicitly authorized for the pilot.

The detector evaluation can run as a separate pilot when suitable samples are available. It does not authorize importing unrelated Chat Bridge captures, and its measurements must not be extrapolated to the later background models or the optional grouping module.

## First implementation slice

The [workspace and submission registry plan](2026-10-30-studio-media-foundation.md) implements milestone 1 only. Its submission state is `awaiting_upload`. It accepts metadata, not ZIP bodies, and has no extraction, image decoder, analysis worker, browser interface, or biometric implementation.

This deliberately small slice establishes studio identity, photographer attribution, stable submission references, and retry behavior before large bytes and derived assets are introduced.

## Follow-on planning boundaries

For milestone 2, the owner selected resumable intake inside the existing Node service after comparing it with a separate tusd deployment. The [resumable intake plan](2026-10-30-studio-media-intake.md) implements authenticated tus core requests with a SQLite offset journal, disk reservations, and a distinct `bytes_verified` state. A synthetic maximum-size transfer passed interruption/restart/resume and declared-checksum verification. Independent review completed; its allocation/cancellation finding was fixed and regression-tested. ZIP inspection and extraction remain milestone 3.

Milestone 3 must keep contributed original-image limits separate from the catalog's 8 MiB capture limit. Keep entry content-addressing separate from submission provenance, profile declarations, permission grants, and scene baseline designation.

Before milestone 4, pin and record the exact detector assets and runtime pair. Before milestone 5, pin scene-model assets independently and evaluate the background-only input boundary. The resource figures in the proposal remain pilot estimates until measured.

The optional [studio collection-grouping module](../../proposals/2026-10-30-studio-collection-grouping-boundary.md) remains a reserved studio-only analysis branch and reviewed metadata boundary. This roadmap does not provide its matching model, algorithms, thresholds, or implementation tasks. Its scope spans eligible submissions across photographers, projects, and sets in one studio, with participant opt-in specifically covering that use.

## Planning status

- The proposal baseline is agreed.
- Milestone 1 is implemented as a separate operator-only metadata registry. Independent review completed; the initialization recovery finding was corrected and regression-tested, as recorded in the acceptance evidence.
- Milestone 2 is implemented and reviewed using the owner's selected integrated Node approach; [acceptance evidence](../../manual-testing/2026-10-30-studio-media-intake.md) records the actual 1 GB checks, recovery tests, review fix, and deferred Minor.
- Milestone 3 has an owner-approved [import and review metadata design](../specs/2026-10-31-studio-media-import-design.md) and an implemented [detailed plan](2026-10-31-studio-media-import.md) merged locally into `main` on 1 November 2026, with final independent review findings fixed. It uses managed workers, safe expansion, retained originals, explicit per-entry outcomes, and revisioned declarations. Synthetic HTTP/native-worker, crash-recovery, 1 GB intake and extension regression checks are recorded in the acceptance evidence.
- For milestone 4, the owner approved the [detection/crop/exclusion review design](../specs/2026-11-01-studio-detection-review-design.md), selecting YuNet plus MediaPipe and a private visual correction page. The owner approved the [detailed implementation plan](2026-11-01-studio-detection-review.md), whose technical workflow now includes pinned CPU models/runtime, durable derived storage, purpose-scoped grants, manual region reviews, the private correction UI and evaluation/HTTP/browser/crash checks. Fixture resource measurements are in the [evaluation addendum](../../proposals/2026-11-06-studio-detection-evaluation-addendum.md). Final independent branch review completed; all seven Important findings were addressed with regression-backed fixes, and two Minor items are recorded in the acceptance evidence; representative studio-quality assessment and general intake acceptance remain pending.
- Milestones 5–7 require their own detailed plans before implementation.
- Chromium review checks, native detection/containment and technical fixture measurements have been performed. Photographer-facing browser upload, representative studio evaluation, deployment/restore acceptance and workload sizing remain pending. The acceptance records distinguish those scopes.
