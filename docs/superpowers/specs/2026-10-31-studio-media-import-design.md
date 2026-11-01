# Studio media import and review metadata

**Owner-approved milestone 3 design — 31 October 2026.** This builds on the merged [intake service](../../../studio-media-server/README.md), the approved [studio proposal](../../proposals/2026-10-30-studio-image-processing-proposal.md), and the [delivery roadmap](../plans/2026-10-30-studio-media-roadmap.md). The [detailed implementation plan](../plans/2026-10-31-studio-media-import.md) was merged locally into `main` on 1 November 2026; [synthetic acceptance evidence](../../manual-testing/2026-10-31-studio-media-import.md) records the checks. Final independent branch review found two Important issues; both are fixed with regressions in the acceptance record. The owner selected local integration; merged verification is recorded in the acceptance evidence.

## Intent

Turn one studio's contributed ZIP into retained original images, an entry-by-entry import report, and reviewable declarations. Preserve photographer/submission provenance across deduplication, and allow explicit scene baselines to be mixed with ordinary images. A failed image must not restart the collection or disappear from its report.

The existing service proves stored byte length and SHA-256 and exposes `bytes_verified`. It does not inspect ZIP contents. Its database owns studio identity and process ownership, and its upload DELETE currently removes retained ZIP bytes. Import therefore needs a durable job, a source-archive lease, separate original storage, and deletion coordination before decoding begins.

The result remains a private, operator-only API pilot. Image detection, crops, matching, scene features, artwork, a browser interface, and production participant/contributor roles are later work. The optional contributed-collection grouping capability remains at its [agreed architectural boundary](../../proposals/2026-10-30-studio-collection-grouping-boundary.md).

## Approaches

| Approach | Benefit | Cost |
| --- | --- | --- |
| Managed worker processes under the existing Node service | Preserve the API and sole SQLite owner; isolate archive parsing and native image decoding; local durable jobs are sufficient for the pilot | Requires a worker launcher with verified OS resource/isolation controls and a bounded worker protocol |
| Separate processing service | Independent deployment/scaling and a possible later multi-host queue | Adds another service lifecycle, authentication boundary, and deployment contract before distributed processing is needed |

**Selected approach:** managed workers, approved with this design and consistent with the existing Node coordinator. The owner previously selected integrated Node upload handling. The distinct-service alternative does not change studio isolation or move images to an outside provider.

**Approved engineering defaults:** operator APIs first; one active import; staged publication after archive inspection; individual image failures produce a partial report; original-byte deduplication is studio-local; Linux worker containment is required before untrusted parsing/decoding. These originated as engineering recommendations.

## Success and limits

- Accept only an existing, same-studio, `bytes_verified` upload. Recompute its complete hash before import and compare it with the recorded actualSha256; do not trust a filename or a previous size check.
- Keep original contributed bytes unchanged. Decode only for validation/technical metadata; orientation normalization and privacy-preserving derivatives come later.
- Account for every discoverable archive entry as imported, rejected, ignored with a reason, or awaiting review. An unreadable/truncated directory produces an explicitly incomplete inventory, never a claim that every hidden entry was accounted for.
- Keep image bytes, image-occurrence provenance, declared profiles, permission references, and baseline roles in distinct records.
- Never equate a profile declaration with verified identity, permission approval, or an association for every face in a group photograph.
- Preserve human review when work resumes or is retried. Never infer identities, roles, or scenes from an image, basename, or apparently empty photograph.

The proposal's pilot limits carry forward: **1,000,000,000 compressed bytes; 8,589,934,592 expanded bytes (8 GiB); 10,000 entries including directories and non-images; 67,108,864 bytes per image (64 MiB); 64,000,000 pixels per image; static JPEG/PNG/WebP only.** Nested, encrypted, and multipart archives are rejected. RAW, animation, other codecs, and non-image documents are reported rather than silently converted or discarded.

## Workflow and visibility

1. The operator starts an import with an immutable settings snapshot and a UUID retry key. A transaction validates the upload, records the job and source lease, and enforces queue limits. Replays return the same job; changed settings with the same key conflict.
2. The coordinator rehashes the archive, then runs a read-only inventory worker. It validates directory structure, paths/types, counts, and declared expansion limits before admitting extraction space. No original-image references are published yet.
3. Reserve the candidate byte total against an original-storage budget and actual free space. Stream entries through a bounded parser worker; the coordinator counts bytes, checks CRC-32 and SHA-256, and writes private candidate files using server IDs. Never extract contributor paths onto the filesystem.
4. For each candidate image, a separately contained decoder checks format, static-image status, dimensions, and full pixel decoding. Keep valid candidates staged; record per-image errors and continue. Decode results contain only allowlisted technical fields, not arbitrary EXIF/GPS data.
5. After archive inspection finishes without an archive-wide failure, publish validated objects and their contribution references with durable publication intents. Final report visibility is committed as one job result; it can explicitly contain rejections, unsupported entries, and unresolved declarations.
6. The operator reviews assignments and baseline roles through versioned API actions. Later analysis/artwork eligibility remains a separate purpose/permission decision.

Before the final commit, candidate assets are visible only as job progress/report records. A late archive-wide failure cannot expose a partially published image collection. Per-entry progress is durable so an interrupted decode does not force already validated images through the decoder again. Reopening ZIP streams can use random access; earlier successful payloads need not be expanded again.

Initially support one immutable import settings snapshot per uploaded ZIP. A different retry key with identical normalized settings still returns that upload's existing job; changed settings conflict rather than create competing imports. Retrying interrupted work resumes that job. Persist entry IDs by upload plus central-directory ordinal so inventory replay does not duplicate entries. Correct declarations through explicit review actions; automatic re-import generations are later work.

## Failure policy

| Condition | Outcome |
| --- | --- |
| Invalid ZIP structure, unsafe/ambiguous path, link/special entry, encryption, nested archive, multipart structure, archive-wide count/expansion breach | Archive rejected; publish no new contribution references; mark staged successes as not imported because the archive was rejected |
| Unsupported ordinary file or recognized OS sidecar | Explicit per-entry ignored/unsupported reason; no image conversion or automatic profile inference |
| Corrupt image, entry CRC/size mismatch, excessive image bytes/pixels, animation, decoder failure or image time/memory limit | Reject that image with the specific reason; continue when the archive directory remains traversable and global limits remain enforceable |
| Parser/worker failure prevents reliable continuation | Job interrupted/failed, inventory completeness stated; retain checkpoints and report remaining inventoried entries as not processed |
| Malformed manifest, unknown reference, missing target, hash disagreement, conflicting declarations | Preserve the declaration error/conflict for review; do not silently fall back to a different profile/permission source |
| Disk failure or cancellation | Stop workers, invalidate the attempt, retain correct reservations/leases until durable cleanup, and report the result explicitly |

Declared uncompressed sizes are upper bounds for each streamed entry, never permission to exceed the global limit. Stop before writing bytes beyond either limit. CRC/size checks are application requirements even when a library detects some size errors. Unsupported bodies that are not decompressed are labelled accordingly; the report does not claim their payloads were validated.

## Archive and image validation

Use a disk/random-access ZIP reader; do not load the 1 GB archive into a buffer or reuse the extension's JSZip backup/export path. A candidate is **yauzl** with lazy entry iteration, strict filenames, and entry-size validation. Its documentation explicitly leaves CRC-32 checking to the application. Pin and audit the published release before implementation; the upstream package manifest currently identifies 3.4.0, MIT. [Upstream API and limitations](https://github.com/thejoshwolfe/yauzl), [package manifest](https://raw.githubusercontent.com/thejoshwolfe/yauzl/master/package.json)

Reject absolute/drive/UNC paths, backslashes, `.`/`..` or empty segments, control characters, alternate-stream colons, trailing dot/space components, and unsupported special/link metadata. Validate the entire directory before publication, including directory/file prefix collisions. Preserve the decoded source path separately from its canonical lookup key; use NFC normalization followed by Unicode Default Case Folding (non-Turkic) for path collisions and manifest lookup, with its Unicode version recorded in the importer version. Reject collisions rather than choosing a winner. Proposed path bounds: 1,024 UTF-8 bytes, 32 segments, 255 UTF-8 bytes per segment. Preserve raw name bytes or a digest when decoding is ambiguous; ambiguous names are rejected.

Detect formats from bytes before invoking a decoder and allow only the agreed codecs. Check extension/signature disagreements as entry errors. Explicitly detect APNG and animated WebP; a decoder reading only a first frame must not turn animation into an accepted static image. Validate regular stored/deflated ZIP entries; ZIP64 metadata may be accepted when all values fit the application's limits, but split disks, encrypted entries, and unsupported compression fail with reasons.

Use **Sharp/libvips** as the proposed image-validation engine. Metadata inspection alone does not decode compressed pixels, so require a full decode whose pixel output is discarded through a bounded sink. Set the 64,000,000-pixel input limit, strict invalid-input handling, a loader allowlist, one libvips thread, and bounded/disabled caches. No resized replacement becomes the original. [Metadata behavior](https://sharp.pixelplumbing.com/api-input/), [constructor controls](https://sharp.pixelplumbing.com/api-constructor/), [loader/cache/concurrency controls](https://sharp.pixelplumbing.com/api-utility/)

## Worker and capacity boundary

The Node API remains the only SQLite writer and final-storage publisher. Workers get only the current read-only input, runtime code, bounded private temporary space, and a bounded communication channel. They do not receive database access, administrator credentials, other submissions, or network access. Candidate paths and original-store paths are chosen by the coordinator, not worker output.

The archive worker streams bounded entry frames back to the coordinator; the coordinator writes/counts/hashes candidate bytes. The decoder receives one read-only candidate and returns bounded technical metadata. This keeps bulk writable storage under the coordinator's quota enforcement and avoids granting a native decoder write access to the original library. Proposed frame ceilings are 16 KiB for control/metadata and 64 KiB for binary chunks. Validate message lengths, types, job/attempt IDs, ordering, and byte totals; stderr/log output is bounded and cannot become a protocol message.

| Proposed operating bound | Default |
| --- | --- |
| Active imports / queued jobs | 1 / 4 per studio |
| Archive-worker memory | Hard OS limit 256 MiB |
| Decoder-worker memory | Hard OS limit 2 GiB; one decoded image at a time |
| Worker CPU | At most one CPU equivalent per active worker; one libvips thread |
| Worker private temporary space | 64 MiB, separate from coordinator-managed candidate storage |
| Per-image decode / job execution budget | 30 seconds / 60 minutes, excluding queue time |
| Automatic transient retries | At most 2; do not repeat deterministic corrupt/unsupported input failures |
| Original-byte budget | Configurable; proposed default 80 GiB, charged for reservations and unpublished objects as well as retained originals |
| Free-space reserve | Retain the intake service's 1 GiB headroom; separately account for archive, candidate, and original reservations |

These are engineering starting limits for measurement. They do not replace the host-capacity calculation or imply all valid images finish within a time promise. A V8 heap flag or RSS polling alone does not cap native decoder memory. Require a launcher that verifies process-tree memory/CPU, filesystem and network isolation; if unavailable, report processing unavailable before parsing/decoding instead of silently running unconfined. A Linux systemd/cgroup plus namespace adapter is the preferred local candidate; exact packaging and supported-host checks are builder choices to settle before the implementation plan. [systemd resource controls](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html), [Node heap-limit scope](https://nodejs.org/docs/latest-v24.x/api/cli.html#--max-old-space-sizesize-in-mib)

Persist each attempt's worker identity before launch. If the coordinator dies, workers may outlive it: recovery must stop and confirm termination of known stale process groups/units before releasing source leases or deleting files. Workers never commit database state themselves. A cancelled or replaced attempt cannot publish late results. Repeated decoder crashes exhaust a bounded retry budget and leave an explicit resumable/manual-review outcome rather than restarting the collection indefinitely.

Reserve the preflight candidate byte total, capped at 8 GiB, rather than requiring an unconditional 8 GiB free for a tiny archive. Treat original and candidate storage as the same filesystem for atomic promotion; cross-device copies are outside this initial implementation. Final objects may share identical bytes within the studio, but each submission entry retains its own reference, credit, declarations, and lifecycle.

## Storage, leases, recovery, and deletion

Add separate durable import jobs/attempts, archive leases, entry inventory/results, publication intents, blob records, contribution references, declaration sources, and review revisions. Keep upload state separate from import and review state; `bytes_verified` must not become a synonym for imported or approved.

Candidate files use opaque IDs under a private per-job directory; final objects use coordinator-computed SHA-256 keys. Fsync file/directory changes before corresponding reference commits. Rehash an existing object before deduplicating against it; an existing same-sized file is insufficient evidence of integrity. Keep publication intents across the file/SQLite boundary so a crash cannot make an unpublished object disappear from accounting or orphan cleanup.

Publication/reuse and last-reference deletion share a per-blob guard and durable pins, not merely the single SQLite writer. Pending publication pins keep an object alive before final report visibility. Cleanup can remove an object only when it has neither live contribution references nor publication/read pins, and no open worker uses it. Do not silently overwrite an existing object whose content fails its hash check; report storage corruption for operator repair.

An active/queued job leases its ZIP. Existing upload DELETE must return an archive-in-use conflict while that lease exists; cancelling an import first stops its workers and cleanup before releasing the lease. Source-archive deletion is not withdrawal of already imported originals. Add a distinct `retired` archive state for successful post-import ZIP cleanup, without changing the import's completed outcome; retired resources return 410 on HEAD/PATCH and release the archive charge only after durable deletion. Terminal import replays still return the recorded job when its ZIP has retired.

Add an explicit submission-media withdrawal action that stops jobs, revokes that contribution's references/review eligibility, and deletes bytes only when no remaining live contribution needs them. Shared bytes do not transfer another contribution's permission. Keep minimal deletion/audit tombstones and retry physical cleanup before releasing its storage charge.

After a fully accounted import, retain the ZIP for the proposed 48-hour review window. For a result containing rejected/unsupported/unresolved items, start that window only after the operator acknowledges the report; failed/interrupted jobs retain their ZIP until explicit cleanup.

**Original retention in this pilot is manual:** retain originals until explicit contribution withdrawal, with the shared-reference rule above. Do not silently assign a project expiry or claim automatic term-based deletion. Project/studio retention-term metadata, scheduled expiry of originals, general participant-facing withdrawal, role enforcement, backup expiry, and deletion-preserving restore remain rollout gates. Those controls must implement the agreed studio/project terms before general studio intake. The approved roadmap assigns operational retention to milestone 7; the current project registry has no retention term to enforce.

## Declarations and review metadata

Use explicit studio-local profile/permission/scene references; do not infer or create profiles from a folder name without an operator-supplied mapping. Display labels are not stable identity keys. An image can carry several declared profile associations, but none assigns every detected region to a person. Cross-photographer/project browsing follows these explicit within-studio references; it does not count verified unique individuals.

Supported declaration inputs are submission defaults, explicit folder mappings, one designated CSV manifest, and later operator review. The proposed manifest default is root `manifest.csv`, with an explicit path/disable option in the import settings. Bound it to 1 MiB, 10,000 rows, and 4,096 bytes per record; require strict UTF-8 (optional BOM) and the declared column schema. Preserve the manifest bytes/checksum and row provenance privately.

The existing proposal's fields remain `path`, `profile_ref`, `permission_ref`, optional `sha256`, `asset_role` (`source`/`scene_baseline`), and optional `scene_ref`. Paths resolve against the validated inventory, never by basename. Empty profile_ref can deliberately mean unassigned, especially for a baseline; empty permission_ref never grants a default authorization. Unknown references, duplicate/conflicting rows, missing/rejected targets, and checksum mismatches require review.

Defaults apply only where no more-specific claim exists. Folder mapping uses the explicitly configured longest matching folder prefix. Manifest/folder disagreements remain visible conflicts; no first/last-row winner. Explicit baseline rows do not inherit a default performer merely because other images in the upload do. A baseline can contain people and still requires the later exclusion/review pipeline. Its role grants no artwork permission.

Store source claims separately from confirmed review actions. Permission references are declarations rather than proof or an automatic grant of processing/export purposes. All later consumers must check the relevant contribution and verified purpose grant, never just a deduplicated blob or profile label. Review APIs use expected revisions and retry keys; stale edits conflict. Retries cannot overwrite manual review. Corrections append provenance rather than modifying original image bytes or pretending an algorithm verified identity.

## API and report shape

Extend the authenticated operator API with import start/status/cancel, paginated entry reports, profile/permission/scene reference registration, declaration review, report acknowledgement, capacity, and explicit contribution withdrawal. Exact route/type names belong in the implementation plan. Keep JSON body/label validation consistent with the current service; image/ZIP bytes never pass through the JSON reader.

The report exposes the job/version/attempt state, inventory completeness, entry totals by outcome, retained-original bytes/count, unresolved declaration count, cancellation/cleanup status, and per-entry reason/provenance. Use distinct completed, completed-with-issues, rejected, interrupted, cancelled, and withdrawn outcomes. No supported images is an explicit issue, not a successful photo import. Filenames are untrusted text and never HTML or filesystem targets.

This milestone provides API review and synthetic fixtures; it does not add a browser viewer or original-download endpoint. The UI can later consume these stable reports and revisioned actions without weakening the source-access boundary.

## Delivery and acceptance

Write separate implementation tasks for the durable job/lease lifecycle, contained worker protocol, archive inventory/streaming, original publication/cleanup, image validation, and declaration/report APIs. Their order is dependency-driven within one import workflow, not independent studio services.

Acceptance must exercise actual worker containment and supported-host failures, API responsiveness, ZIP source rehash mismatch, traversal/links/collisions, actual expansion and entry limits, CRC/size errors, corrupt/static/animated formats, 64 MiB/64-million-pixel bounds, malformed manifests, mixed baselines, conflicting declarations, and deduplicated bytes with separate provenance.

Kill/restart at candidate write, validation, object rename, final reference commit, acknowledgement/retention, and deletion boundaries. Race import start against ZIP DELETE; race cancellation/withdrawal against worker output and publication. Prove stale workers exit before leases/space are released, every report is explicit about partial/incomplete work, reviewed metadata survives retry, and withdrawing one contribution preserves only independently live references. Run the existing intake/extension regressions and measure a representative synthetic/authorized pilot; do not claim model performance or production readiness from these import checks.

No dependencies, product code, runtime services, or production data are changed by writing this design. Implementation starts only after design approval and its detailed plan review, using the owner's preserved direct execution method and final independent review.

## Design check

A fresh builder review identified one planning ambiguity: whether this milestone includes automatic original-image expiry. The retained milestone-7 boundary and the explicit manual pilot policy above resolve it. The owner approved this design, including managed workers and manual original retention. The detailed plan settles launcher packaging, dependency pins, and implementation interfaces; actual containment and processing remain implementation acceptance checks.
