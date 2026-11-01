# Studio Media Import and Review Metadata Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Import a verified studio ZIP into retained originals and an explicit entry report, then support declared profile/permission/baseline review without losing provenance or weakening upload/deletion guarantees.

**Architecture:** Keep the existing Node API as the sole SQLite writer, quota owner, and original-file publisher. Use systemd/cgroup and bubblewrap workers for ZIP reading and image decoding, with bounded framed pipes and read-only inputs. Durable leases, publication pins, and attempt IDs govern recovery, visibility, withdrawal, and ZIP retirement.

**Tech Stack:** Node `>=24.18.0 <25`, TypeScript, SQLite, Node filesystem/crypto/zlib, yauzl **3.4.0**, Sharp **0.35.5**, csv-parse **7.0.3**, `@types/yauzl` **3.4.0**, Vitest. The existing tus dependency remains unchanged.

**Spec:** The owner-approved [import design](../specs/2026-10-31-studio-media-import-design.md), building on [milestones 1–2](2026-10-30-studio-media-roadmap.md). Read the design and this plan together. The owner's direct/native execution method and one final independent branch review remain selected.

## Global Constraints

- Separate private deployment, database, originals, and credentials per studio. No catalog runtime imports or shared image volume.
- **1,000,000,000 compressed bytes; 8,589,934,592 expanded bytes; 10,000 entries including directories and non-images; 67,108,864 bytes per image; 64,000,000 pixels per image.**
- Static JPEG/PNG/WebP only. Reject nested/encrypted/multipart archives; explicitly report unsupported files and animation.
- Originals are unchanged bytes. Profile declarations, permission references, photographer credits, baseline roles, and content hashes are separate records.
- One active import, at most four queued imports; decoder works on one image at a time. At most two automatic transient retries, without resetting the persisted 60-minute execution budget. Decode deadline 30 seconds.
- Hard OS worker memory limits: archive/probe **268,435,456 bytes**; decoder **2,147,483,648 bytes**. CPU quota at most one CPU equivalent, TasksMax **32**, private temporary filesystem **67,108,864 bytes**, no swap.
- Original-storage quota: **85,899,345,920 bytes (80 GiB)** approved pilot default, including reservations/unpublished files. Preserve **1,073,741,824 bytes** filesystem headroom and the separate intake quota.
- Frame ceilings: **16,384 bytes** control JSON and **65,536 bytes** binary payload. Manifest: **1,048,576 bytes**, **10,000 data rows**, **4,096 UTF-8 bytes per serialized record**.
- Paths: **1,024 UTF-8 bytes**, **32 segments**, **255 UTF-8 bytes per segment**. Normalize with Unicode 17 NFC, full non-Turkic case folding, then NFC for the lookup key; preserve the source name separately.
- ZIP cleanup: **172,800,000 ms (48 hours)** after a clean import, or after acknowledgement of a report with issues. Original retention remains manual until explicit withdrawal; automatic project-term expiry remains milestone 7.
- Preserve authenticated operator-only loopback access, 16,384-byte/5,000-ms JSON limits, generic errors, and no original-download route. No detection, biometric implementation, artwork, or browser UI in this plan.

## Review Focus

- Import admission, upload DELETE, ZIP retirement, and a surviving old worker must share leases/guards so no source is deleted or capacity released while still in use: tasks 1, 2, 6, 9.
- Unsafe/ambiguous Unicode names, directory/file collisions, or an incomplete inventory must never publish a partial image collection or claim a complete inventory: task 3, final acceptance.
- Reusing the same bytes across photographers, including interrupted publication, must preserve distinct contributions and survive one contribution's withdrawal: tasks 4, 8, 9.
- Forged/oversized worker frames, corrupt payloads, valid-looking image headers, animation, and resource-limit failures must remain bounded without crashing the API: tasks 2, 3, 5, 6.
- Blank baseline profiles, missing permissions, conflicting declarations, and replayed/stale review actions must not inherit an unintended profile/grant or overwrite a reviewer: tasks 7, 8.

---

## Planning findings and settled choices

### Dependencies and Unicode data

Published package versions/engines/licenses were verified with `npm view` during planning, without installing them. Runtime dependencies are yauzl 3.4.0 (MIT), Sharp 0.35.5 (Apache-2.0), and csv-parse 7.0.3 (MIT); add `@types/yauzl` 3.4.0 as a dev dependency. Record the installed libvips/native-codec versions and their notices in the acceptance inventory. Pin exact versions and lockfile integrity; do not run broad audit upgrades as part of import.

Use the official **Unicode 17.0.0** CaseFolding data, not the investigated `unicode-case-folding` dependency: its pinned 1.1.2 generated table did not match Unicode 17 (1,606 mappings versus 1,585). The current Node 24.18.0 runtime reports Unicode 17.0 / ICU 78.3. Vendor the official data with Unicode License V3 and its copyright notice; load only C/F mappings, not S/T, and verify SHA-256 **`ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183`** before use. [Official data](https://www.unicode.org/Public/17.0.0/ucd/CaseFolding.txt), [license](https://www.unicode.org/license.txt)

Record the worker bundle hashes, importer/protocol version, Node/ICU/Unicode versions, data checksum, package versions, and native decoder versions in an importer fingerprint. Resume uses the recorded fingerprint; a mismatch leaves the job interrupted with `importer_version_mismatch`, rather than silently reprocessing reviewed data under new rules.

### Supported worker launcher

Use Linux cgroup v2, a user systemd manager, and bubblewrap. A planning-time transient unit successfully ran `/usr/bin/true` under the requested resource properties and new namespaces on systemd 259.5 / bubblewrap 0.11.1. This confirms launcher availability only; task 2 verifies actual controls and isolation, and task 5 verifies the native decoder.

Launch with argument arrays, never a shell or caller-supplied command. Use `systemd-run --user --quiet --wait --pipe --collect --unit=<persisted-unit>` with MemoryMax by worker kind, MemorySwapMax=0, CPUQuota=100%, TasksMax=32, KillMode=control-group, NoNewPrivileges=yes, TimeoutStopSec=5, and RuntimeMaxSec bounded by the remaining job budget. Unit names are `studio-media-<studio UUID>-<worker-run UUID>.service`.

Bubblewrap creates new user/PID/network/IPC/UTS/cgroup namespaces, drops capabilities, disables nested user namespaces, uses a new session, and clears the environment. Bind only the Node executable, required public runtime libraries, compiled worker code/package metadata/node_modules, and the single current input read-only. Do not bind the worktree, home directory, database, entire data directory, or parent environment. Mount new proc/minimal dev, a 64 MiB `/tmp`, and make the root/proc/dev ordinary filesystem paths read-only. Discard decoded pixel output through `/dev/null`. Test the final mount profile rather than assuming an empty root is read-only.

The worker sends a hello then waits. Before permitting input processing, inspect the unit's actual cgroup files (`memory.max`, `memory.swap.max`, `cpu.max`, `pids.max`) and namespace/probe results. Unsupported hosts/missing controls/runtime files produce `worker_isolation_unavailable` without an unconfined fallback; metadata/intake and existing report access continue. Persist unit identity before launch, then its verified cgroup path. Stop/recovery confirms the unit/cgroup is empty, not merely that the systemd-run client exited.

### State, identity, and capacity

Keep the existing `Submission.state` as upload/archive state and add `retired` to its union. Import summaries are separate. Import states: `queued`, `hashing`, `inventory`, `waiting_capacity`, `streaming`, `validating`, `publishing`, `interrupted`, `cancel_requested`, `completed`, `completed_with_issues`, `rejected`, `cancelled`, `withdrawn`. Interrupted/waiting jobs retain the ZIP lease and any reservations; no active worker is implied. Waiting-capacity jobs count toward the four queued slots; manual retry checks queue capacity again. Resume/retry is explicit once automatic transient retries are exhausted.

One settings snapshot/job per upload, regardless of retry key. Start/review/ack/withdraw retry keys are workspace-scoped UUIDs with operation/request digests. A key reused for another request conflicts. An identical start with a new key maps to the same job; a changed snapshot conflicts. Replay is checked before current source availability, queue, or worker availability, so a completed job remains replayable after ZIP retirement. Entry UUIDs are persisted once for `(job_id, ordinal)`; ordinal is one-based central-directory order.

`ImportSettings` is `{ manifestPath: string | null; defaults: { profileRef: string | null; permissionRef: string | null }; folders: { path: string; profileRef: string | null; permissionRef: string | null }[] }`. Default manifestPath is `manifest.csv`; null disables recognition. At most 100 folder mappings, unique canonical prefixes, with the existing JSON body limit still applying. Canonicalize paths and NFC/trim references before digesting; references are case-sensitive, at most 128 code points, and cannot contain C0/DEL controls. Defaults are fallback claims; they do not override explicit blank fields or baseline rows.

Original budget = live/deleting/corrupt blob bytes plus each job's outstanding reservation. Admit the full declared candidate total (images plus designated manifest), at most 8 GiB, without assuming deduplication. Filesystem admission separately requires new reservation + outstanding unwritten reservations + 1 GiB headroom. Candidates/promoted-but-unpublished objects remain charged to their job; final publication exchanges its reservation for newly live unique blob bytes atomically. Do not count those unpublished bytes twice. Cleanup retains the charge until durable deletion or a separately accounted live/pinned owner takes responsibility.

### Schema and module map

Use migration **4** for jobs/attempts/worker identities/archive leases and the upload `retired` outcome; **5** for original storage/publication/accounting; **6** for reference/claim/review data. Implementation adds **7** for indexed submission withdrawal tombstones, including withdrawal before upload/import exists. Preserve the current outer initialization transaction and SAVEPOINT migration behavior. Rebuild the upload CHECK-constrained table before creating new inbound foreign keys; preserve every upload row, offset, digest, tombstone, and the single-active-upload index.

| Records | Required identity/relationships |
| --- | --- |
| `import_jobs`, `import_requests` | Unique upload FK; settings JSON/hash, importer fingerprint, state, active attempt, elapsed budget, report revision/ack/retire timestamps; retry key/digest→job |
| `import_attempts`, `import_worker_runs` | Monotonic attempt number/token; persisted worker UUID/unit/kind/entry/cgroup/state; no result applies to a different active attempt |
| `archive_leases` | Upload/job FKs, unique pair; created atomically with a new job and removed only after workers and job cleanup permit it |
| `import_entries` | Unique job/ordinal; source-name bytes/hash, decoded path/key, bounded header, payload/candidate/validation outcomes, reasons and checkpoints; no automatic person ID |
| `media_reservations`, `media_blobs`, `media_publications`, `media_refs`, `media_deletions` | Job charge; SHA-256 blob key/bytes/kind/technical metadata/physical state; publication pins; unique entry contribution reference; durable deletion intents |
| `media_references`, `entry_claims`, `entry_reviews`, `media_actions` | Kind+studio-local ref uniqueness; immutable source/row claims; append-only review revisions; retry keys with immutable action results |

Core modules live under `studio-media-server/src/`: `imports/` owns jobs/policy/coordinator; `workers/` owns protocol/launcher/readers; `originals/` owns files/publication/cleanup; `declarations/` owns references/CSV/claim resolution; `review/` owns reports and revisioned actions. HTTP modules only authenticate/validate/dispatch. Native decoder imports stay in the image worker, not the API module graph. Module contracts below are internal typed APIs, not arbitrary plugins.

### Operator API contract

| Route | Result |
| --- | --- |
| `POST /api/v1/submissions/:id/import` | `{ settings }` + UUID key → 202 `{ import, replayed }`; identical replay 200; unknown source 404, conflicting settings/key 409, full queue 409, unavailable worker 503 |
| `GET /api/v1/submissions/:id/import` | `{ import: ImportSummary | null }`; unknown submission 404 |
| `GET /api/v1/imports/:id` | Summary, inventory completeness, report revision/counts, elapsed/cleanup status; no filesystem path |
| `GET /api/v1/imports/:id/entries?after=0&limit=100` | One-based ordinal cursor, limit 1..100, `{ items, nextAfter }`; entry report includes source claims and current review |
| `POST /api/v1/imports/:id/retry` | UUID key, `{}`; resume the same snapshot/checkpoints; no new automatic retry allowance or execution-budget reset |
| `POST /api/v1/imports/:id/cancel` | UUID key, `{}` → 202 with current summary; terminal cancellation/replay is idempotent |
| `POST /api/v1/imports/:id/acknowledgements` | UUID key, `{ expectedReportRevision }`; only terminal accounted reports; first accepted timestamp anchors the 48-hour window, replay cannot extend it |
| `POST /api/v1/media/references` | UUID key, `{ kind: 'profile' | 'permission' | 'scene', ref, name? }`; create explicit studio-local reference, never a purpose grant |
| `GET /api/v1/media/references?kind=...&after=0&limit=100` | Stable creation sequence; no name-based merging |
| `PUT /api/v1/import-entries/:id/review` | UUID key, `{ expectedRevision, disposition: 'accepted' | 'excluded', profileRefs: string[], permissionRef: string | null, assetRole: 'source' | 'scene_baseline', sceneRef: string | null }`; missing refs/stale revision conflict; replay returns its original review revision |
| `POST /api/v1/submissions/:id/media-withdrawals` | UUID key, `{}` → 202; revoke contribution visibility immediately, stop jobs and durably remove unshared bytes asynchronously |
| `GET /api/v1/import-capacity` | Worker availability/reason, original limit/charges/free budget, active/queued jobs; authenticated |

All routes use the existing Bearer check before lookup/body handling. JSON remains 16,384 bytes/5 seconds. Profiles are image-level declarations, not region identities; permission references confer no processing/export approval. No new source-download endpoint. Existing ZIP DELETE returns 409 `archive_in_use` when leased; HEAD/PATCH on retired resources returns 410.

`ImportSummary` has IDs, upload/submission IDs, state, importerId, activeAttemptId, createdAt/updatedAt, inventoryComplete, reportRevision, counts, elapsedMs, retryCount, cleanupPending, acknowledgedAt/retireAt and reasonCode (nullable where appropriate). Counts distinguish imported images, retained manifests, rejected, ignored, not processed, unresolved declarations and pending reviews; no verified-person count. Technical metadata is limited to format, width, height, orientation, channels, bitsPerSample, colourSpace, hasAlpha and hasIccProfile. Use integer-safe lengths and epoch milliseconds.

---

## Task 1: Job journal, source leases, shared upload guard, and archive retirement state

**Files:**
- Create: `studio-media-server/src/imports/{importTypes,importJournal}.ts`, `studio-media-server/src/intake/uploadGuard.ts`
- Modify: `studio-media-server/src/{config.ts,service.ts,storage/migrations.ts,intake/intakeTypes.ts,intake/intakeService.ts,intake/uploadJournal.ts}` and existing configuration/storage/fixture tests
- Test: `studio-media-server/src/imports/__tests__/importJournal.test.ts`, `studio-media-server/src/intake/__tests__/archiveLeases.test.ts`

**Interfaces:** `createUploadGuard(): WithUploadGuard` is the shared UUID/submission operation gate. `openStudioIntake` accepts optional `uploadGuard: WithUploadGuard`; the service constructs one and passes the same instance to imports. Keep intake's pending-operation/shutdown tracking and verifier wake behavior around that gate. `StudioIntake.retire(submissionId: string): Promise<void>` uses deletion reason retired; normal cancellation/expiry/retirement checks leases inside the same UUID guard before filesystem awaits.

`createImportJournal(db: StudioDatabase, now: () => number): ImportJournal` supplies `get(id: string): ImportSummary | null`, `getForSubmission(id: string): ImportSummary | null`, `entries(jobId: string): ImportEntry[]`, `start(uploadId: string, settings: ImportSettings, key: string, importerId: string): { job: ImportSummary; replayed: boolean }`, `claimNext(importerId: string): ImportAttempt | null`, `transition(jobId: string, attemptId: string | null, expected: readonly ImportState[], change: ImportChange): ImportSummary`, `checkpointEntry(jobId: string, attemptId: string, ordinal: number, change: EntryChange): ImportEntry`, `prepareWorker(attemptId: string | null, kind: WorkerKind, entryId: string | null): WorkerRun`, `updateWorker(runId: string, change: WorkerRunChange): void`, `listWorkers(jobId?: string): WorkerRun[]`, `releaseArchiveLease(jobId: string): void`, and `listRecoverable(): ImportSummary[]`. String IDs are UUIDs. start is called under the shared upload guard; each journal mutation owns a synchronous transaction and never awaits. Lease release requires a terminal job, confirmed stopped workers, and completed job cleanup; it does not erase the job/report.

Define shared contracts in importTypes.ts before their consumers: ImportSummary/ImportCounts/ImportSettings, EntryHeader and TechnicalMetadata from the contracts above/below, DeclarationResolution/DeclarationResolver from tasks 4/6, and the row/change types here. WorkerKind is inventory/archive/decode/probe. ImportAttempt has id/jobId/number/importerId/startedAt/remainingMs; WorkerRun has id/jobId/attemptId/studioId/kind/entryId/unitName/cgroupPath/state, with nullable entryId/cgroupPath and state prepared/running/stopped. Only a probe may have null jobId/attemptId; persist it before launch through prepareWorker(null, 'probe', null), so startup capability checks need no fictional submission. ImportEntry has stable id/jobId/ordinal, nullable header/candidateId, and distinct payload/validation/outcome/reason fields. ImportChange and EntryChange allow only their respective mutable checkpoint fields, never IDs/settings/reviews; WorkerRunChange allows cgroupPath/state only. Transition and checkpoint methods enforce the current attempt and increment reportRevision for report-visible changes.

`StudioConfig` adds originalQuotaBytes (default 85,899,345,920; safe integer >=67,108,864) and workerRuntimeDirectory (absolute; default adjacent compiled `dist/workers`). Environment keys are `STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES` and `STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY`. Missing runtime files disable imports rather than intake. Preserve direct-config validation and its service round trip.

- [x] **Step 1: Write failing tests** `startAndLeaseCommitTogether`, `replayBeforeAvailabilityAndQueueChecks`, `retiredArchiveKeepsItsImportReport`, and `leaseWinsAgainstDeleteDuringAdmission`. Pin `expect(replay.job.id).toBe(first.job.id)`, `expect(leaseCount).toBe(1)`, and `expect(deleteResult.status).toBe(409)`. Cover key/settings conflicts, one upload/job, stable ordinal IDs, four queued jobs, stale attempt tokens, atomic migration/reopen, and all legacy upload states surviving migration 4.
- [x] **Step 2: Run** `npm test -- src/imports/__tests__/importJournal.test.ts src/intake/__tests__/archiveLeases.test.ts src/storage/__tests__/database.test.ts src/__tests__/config.test.ts` from `studio-media-server/`. Expected: missing-feature/assertion failures, not a socket-permission substitute.
- [x] **Step 3: Implement the contracts and migration 4.** Job+lease insertion is one transaction under the UUID guard, acquired without yielding between checking the source and inserting the lease. Cancellation/retirement cannot bypass it through the submission-prefixed allocation path. Add retired to all quota exclusions, recovery/tombstone checks, and 410 handling. Keep callback/transaction boundaries synchronous.
- [x] **Step 4: Run the targeted tests, full studio suite, typecheck, and lint.** Expected: all pass, including the existing allocation/cancellation regression and metadata-only submissions.
- [x] **Step 5: Commit** `feat: add studio import journal and archive leases`.

## Task 2: Bounded worker protocol and verified Linux launcher

**Files:**
- Create: `studio-media-server/src/workers/{workerTypes,workerProtocol,linuxWorkerRunner,workerProbe}.ts`
- Test: `studio-media-server/src/workers/__tests__/{workerProtocol,linuxWorkerRunner}.test.ts`, `studio-media-server/src/workers/__tests__/isolation.worker.test.ts`
- Modify: `studio-media-server/{scripts/build.mjs,package.json,vitest.config.ts}`; create `studio-media-server/vitest.worker.config.ts`

**Interfaces:** WorkerKind and WorkerRun use task 1's shared types. `WorkerRunner` supplies `capabilities(): Promise<WorkerCapabilities>`, `start(run: WorkerRun, input: WorkerInput): Promise<WorkerSession>`, `stop(run: WorkerRun): Promise<WorkerExit>`, and `recover(runs: readonly WorkerRun[]): Promise<WorkerRecovery>`. WorkerInput contains a server-selected read-only input path, importer/attempt IDs, kind, and remaining execution budget; only a probe has no input/job/attempt. It never contains admin credentials or arbitrary flags/commands. WorkerSession has `messages: AsyncIterable<WorkerMessage>`, `send(command: WorkerCommand): Promise<void>`, `exited: Promise<WorkerExit>`, and `stop(): Promise<WorkerExit>`.

`createLinuxWorkerRunner(deps: { config: StudioConfig; journal: ImportJournal; now: () => number }): WorkerRunner` constructs the adapter. WorkerCapabilities contains available, nullable reasonCode, and importerId. WorkerExit contains nullable code/signal and reasonCode, plus confirmedStopped; WorkerRecovery contains stoppedRunIds and blockedRunIds. Recovery consumes journal.listWorkers(); blocked runs keep their source leases/charges. A probe has its own persisted run identity and cannot accept a caller-selected executable.

`encodeControl(value: WorkerControl): Buffer`, `encodeData(value: Uint8Array): Buffer`, and `readWorkerFrames(source: Readable, expected: WorkerIdentity): AsyncIterable<WorkerMessage>` use a 5-byte header (one kind byte, uint32 BE payload length), kind 0 strict UTF-8 JSON and kind 1 binary. Every control envelope includes protocol=1, jobId, attemptId and runId; null job/attempt IDs are legal only for the expected probe identity. Binary data is legal only within the current entry's begin/end. Define discriminated commands hello/init/inventory/peek/read/finish and messages hello/entry/inventory_end/prefix/entry_begin/data/entry_end/entry_error/decode_result/failure. Prefix payload is at most 512 bytes; full bodies use binary frames.

- [x] **Step 1: Write failing tests** `rejectsOversizedOrMismatchedFrames` and `backpressureBoundsPayloadConsumption`, covering split headers/payloads, wrong IDs/types/order, 16,385-byte controls, 65,537-byte data, invalid UTF-8/JSON and premature EOF. Assert `expect(payloadBytesBeforeResume).toBeLessThanOrEqual(65_536)` and `expect(checkpointWritesAfterInvalidFrame).toBe(0)`.
- [x] **Step 2: Write host tests** proving effective cgroup values, denial of parent-loopback connectivity and database/other-input access, read-only root/runtime/input/dev paths, 64 MiB tmpfs ENOSPC, and native Buffer allocation killed by a 256 MiB cgroup. Include a descendant process and a runner-client disconnect: stop must leave cgroup populated=0 before returning. Use a trusted probe program, never an HTTP-selectable arbitrary command. Missing controls must produce unavailable, not a skip/fallback inside the implementation.
- [x] **Step 3: Run** `npm test -- src/workers/__tests__/workerProtocol.test.ts src/workers/__tests__/linuxWorkerRunner.test.ts`; expected RED. Add separate `test:worker` script/config for `*.worker.test.ts` and exclude that pattern from the portable studio suite; typecheck still covers both.
- [x] **Step 4: Implement the protocol, launcher and probe.** Persisted names are checked against the studio/run UUID template. Use the settled argument/mount profile above, sanitized environment, bounded stderr (65,536 bytes), five-second initialization/stop deadlines, and actual cgroup verification before init permits processing. A dead CLI alone is not proof of a stopped worker. Native libraries and worker code are the only runtime mounts; do not mount all of `/usr` or the repository.
- [x] **Step 5: Run** portable worker tests, `npm run build`, then `npm run test:worker`. Expected: real isolation assertions pass on the supported host; record an actual unsupported-host blocker if they cannot run. Confirm no transient units remain. The build emits `dist/workers/probe.mjs`; later tasks add their own worker entry points.
- [x] **Step 6: Commit** `feat: add bounded isolated studio worker runner`.

## Task 3: ZIP inventory, Unicode paths, and entry streaming

**Files:**
- Create: `studio-media-server/src/imports/{archivePolicy,unicodeCaseFold,archiveClient}.ts`, `studio-media-server/src/workers/archiveWorker.ts`
- Create: `studio-media-server/resources/unicode-17.0.0/{CaseFolding.txt,LICENSE.txt}`, `studio-media-server/src/__tests__/archiveFixtures.ts`
- Test: `studio-media-server/src/imports/__tests__/{archivePolicy,archiveClient}.test.ts`, `studio-media-server/src/workers/__tests__/archive.worker.test.ts`
- Modify package/lock/build for pinned yauzl/types and copying the pinned Unicode resource beside dist; no runtime network fetches

**Interfaces:** `loadCaseFold17(path: string): Promise<CaseFolder>` verifies the resource digest and returns `{ unicodeVersion: '17.0.0'; fold(value: string): string }`. `createArchivePolicy(folder: CaseFolder): ArchivePolicy` supplies `path(value: string, directory: boolean): { displayPath: string; key: string }` and `inventory(headers: readonly EntryHeader[], settings: ImportSettings): InventoryDecision` (entries, counts, candidateReservationBytes, complete/fatalReason). Path keys are `NFC(fold(NFC(path)))`.

`createArchiveClient(deps: { runner: WorkerRunner; journal: ImportJournal }): ArchiveClient` supplies `inventory(attempt: ImportAttempt, inputPath: string, signal: AbortSignal): Promise<InventoryResult>` and `open(attempt, inputPath, signal): Promise<ArchiveSession>`. ArchiveSession supplies `peek(ordinal: number): Promise<Uint8Array>`, `read(ordinal: number): AsyncIterable<Uint8Array>`, and `close(): Promise<void>`. It revalidates each requested header against the persisted inventory. EntryHeader contains one-based ordinal, bounded decoded/raw name data, flags/method/CRC, sizes, creator attributes, local-header/data bounds, and normalized special-metadata findings. Reject oversized name data without echoing unbounded fields.

- [x] **Step 1: Write failing tests** `canonicalCollisionsRejectTheArchive`, `entryCountIncludesDirectoriesAndUnsupportedFiles` and `truncatedInventoryRemainsIncomplete`, covering traversal/absolute/drive/UNC/backslash/colon/trailing-space names, invalid UTF-8, CP437 and Unicode-extra names, NFC equivalents, `Straße`/`STRASSE`, Greek combining-case equivalents, directory/file prefix collisions, links/special metadata, ZIP64 within limits and split/encrypted/nested archives. Pin `expect(policy.path('Straße/a.JPG', false).key).toBe(policy.path('STRASSE/a.jpg', false).key)`, 10,000 accepted entries versus 10,001 rejected, and `expect(result.inventoryComplete).toBe(false)` on truncated inventory.
- [x] **Step 2: Run** `npm test -- src/imports/__tests__/archivePolicy.test.ts src/imports/__tests__/archiveClient.test.ts`; expected RED. Fixture helpers write tiny stored/deflated ZIPs, including deliberate CRC/size/header faults, without relying on the reader under test.
- [x] **Step 3: Implement reader/policy.** Use yauzl's lazy public APIs and strict filenames; retain fileNameRaw and validate UTF-8/Unicode-extra claims explicitly. Validate decoded names with both the library and application policy. Inspect local data bounds before admitting the inventory, but use normal openReadStream APIs for payloads, not unchecked low-level reads. Reject legacy link-bearing/unsupported UNIX extra metadata; never create filesystem links. All size sums use safe integer/bigint checks. Unknown extra fields/comments are bounded/discarded, not copied into an oversized control frame.

  Inspect at most a 512-byte decompressed prefix of each regular entry before deciding whether to read its full image/manifest body. Archive extension or recognized ZIP/RAR/7z/gzip/bzip2/xz/zstd/tar signature is archive-fatal, even under a misleading image name. Unsupported ordinary bodies can be skipped with an explicit not-validated reason. A full candidate stream is bounded by its declared size and the global/per-file limit; the coordinator computes CRC independently. If a reader cannot continue after an entry-local error, preserve checkpoints and return interrupted rather than claim completion.
- [x] **Step 4: Run** archive unit tests, build, and the actual contained archive worker tests. Expected: no publication for a fatal/incomplete inventory; one entry at a time; no whole-archive buffer. Verify the Unicode file digest and all C/F mappings, with only Unicode 17 normalization accepted for this importer version.
- [x] **Step 5: Commit** `feat: add bounded studio ZIP inventory and streaming`.

## Task 4: Candidate storage, original publication, pins, and accounting

**Files:**
- Create: `studio-media-server/src/originals/{originalTypes,originalJournal,originalFiles,originalStore}.ts`
- Test: `studio-media-server/src/originals/__tests__/{originalFiles,originalStore,recovery}.test.ts`
- Modify: `studio-media-server/src/storage/migrations.ts` (migration 5)

**Interfaces:** `openOriginalStore(deps: { config: StudioConfig; db: StudioDatabase; now: () => number }): Promise<OriginalStore>` supplies `reserve(jobId: string, bytes: number): Promise<void>`, `stage(jobId, attemptId, entry: ImportEntry, source: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<Candidate>`, `validateCandidate(candidateId: string, metadata: TechnicalMetadata | null, kind: 'image' | 'manifest'): Promise<void>`, `discardCandidate(candidateId): Promise<void>`, `publish(jobId, attemptId, result: PublicationResult): Promise<void>`, `withdraw(jobId): Promise<void>`, `recover(): Promise<void>`, `capacity(): OriginalCapacity`, and `close(): Promise<void>`. Candidate has server ID/path, exact bytes, CRC32, SHA-256 and durability state; paths never reach HTTP reports. PublicationResult carries the terminal outcome/counts/declaration resolution produced later by the coordinator.

Also expose `getCandidate(entryId: string): Promise<Candidate | null>` for checkpoint recovery and `readCandidate(candidateId: string, signal: AbortSignal): AsyncIterable<Uint8Array>` for the bounded manifest reader, with a read pin lasting until iterator close. Candidate includes entryId/jobId/attemptId, kind, nullable validated metadata and staged/validated state. PublicationResult is `{ state: 'completed' | 'completed_with_issues'; counts: ImportCounts; declarations: DeclarationResolution; completedAt: number }`; DeclarationResolution contains unresolvedEntries/issueCodes. OriginalCapacity contains limitBytes/reservedBytes/blobBytes/chargedBytes/freeBudgetBytes; chargedBytes is reservedBytes+blobBytes under the settled accounting rule.

Keep file IO, journal SQL and orchestration separate. New private roots are `media/jobs/<job UUID>/<entry UUID>.part` and `media/objects/<two hex>/<sha256>.bin`, directories 0700/files 0600. Blob guards and durable publication/read pins are shared by reuse, final reference creation and last-reference deletion. publish's final transaction updates job visibility, references, blob accounting and reservation release together; do not nest another journal transaction inside it.

- [x] **Step 1: Write failing tests** `publicationIsInvisibleUntilFinalCommit`, `failedCleanupKeepsItsCharge` and `dedupPreservesContributionProvenance`, covering full-length reservations, exact original quota, free-space headroom, partial writes/ENOSPC/fsync failure, CRC/size mismatch, missing/unsafe paths and rename-before-reference crashes. Assert `expect(publicRefsBeforeFinalCommit).toEqual([])`, `expect(chargedAfterFailedUnlink).toBe(previousCharge)`, and that a corrupted same-sized existing blob is not silently reused/replaced. Test two photographers' identical bytes retaining two contribution refs.
- [x] **Step 2: Run** `npm test -- src/originals/__tests__`; expected RED. Use actual temporary files/SQLite; inject only the failing OS operation where a real disk fault is impractical.
- [x] **Step 3: Implement migration 5 and store contracts.** Count/hash actual streamed bytes and compare expected size/CRC before validation eligibility. Fsync candidates and publication renames/directories before journal visibility. Preserve intents/reservations through crashes. A storage cleanup error interrupts finalization rather than hiding leaked candidates behind a completed report. Candidate and object roots must share a filesystem; unknown files stop media admission for operator inspection.
- [x] **Step 4: Run store tests and typecheck/lint.** Include interrupted job A publishing a hash, job B independently committing that hash, then A withdrawal: B's bytes/reference remain and all charges settle correctly. Expected: no orphan cleanup touches a live or pinned object, and no reused hash merges photographer/profile/permission provenance.
- [x] **Step 5: Commit** `feat: add durable studio original storage and publication`.

## Task 5: Full image validation in the contained decoder

**Files:**
- Create: `studio-media-server/src/imports/{imageEnvelope,imageValidator}.ts`, `studio-media-server/src/workers/imageWorker.ts`
- Test: `studio-media-server/src/imports/__tests__/imageEnvelope.test.ts`, `studio-media-server/src/workers/__tests__/images.worker.test.ts`
- Modify package/lock/build/probe for pinned Sharp, decoder bundle and native-version fingerprint

**Interfaces:** `inspectImageEnvelope(prefix: Uint8Array, extension: string): ImageEnvelopeDecision` recognizes JPEG/PNG/WebP and rejects mismatch/unsupported signatures before decoder invocation. Container scanning also checks PNG acTL and WebP animation flags/chunks across the bounded file; it is not limited to an initial page/frame. `createImageValidator(deps: { runner: WorkerRunner; journal: ImportJournal }): ImageValidator` supplies `validate(attempt: ImportAttempt, entry: ImportEntry, candidate: Candidate, signal: AbortSignal): Promise<ImageValidation>`; ImageValidation is `{ ok: true; metadata: TechnicalMetadata } | { ok: false; reasonCode: string }`.

- [x] **Step 1: Write failing tests** `fullDecodeRejectsCorruptPixels`, `animationCannotPassAsItsFirstFrame` and `imageLimitsAreInclusive`, covering corrupt JPEG/PNG/WebP with intact-looking headers, extension/signature mismatch, APNG and animated WebP, 64,000,000 pixels versus 64,000,001, and 67,108,864 file bytes versus one extra. Pin `expect(corruptValidation.ok).toBe(false)`, `expect(animatedValidation.ok).toBe(false)` and `expect(accepted.sha256).toBe(originalSha256)`; the API never stores the discarded decoded pixels.
- [x] **Step 2: Run** envelope tests and build/contained image tests; expected RED. Generate fixtures from trusted code only, in test utilities. Do not add fixture generation or arbitrary code execution to the production worker API.
- [x] **Step 3: Implement the decoder.** Only the image worker imports Sharp. Allowlist JPEG/PNG/WebP file loaders, failOn=warning, limitInputPixels=64,000,000, cache disabled, concurrency=1, and a full raw-pixel stream drained to a bounded discard sink. No resize/first-frame shortcut. Check output metadata/byte counts and allowlist technical fields; no EXIF/GPS dump. Parent enforces the 30-second deadline and verifies process-tree exit after crash/OOM/timeout before releasing the candidate.
- [x] **Step 4: Run** envelope tests, build, all worker tests, typecheck/lint. Expected: real native-memory containment is verified, unsupported loaders cannot be invoked, failures are entry-local where continuation is safe, and no image bytes/original metadata are modified.
- [x] **Step 5: Commit** `feat: validate studio images in isolated workers`.

## Task 6: Import coordinator, checkpoints, retry and visibility

**Files:**
- Create: `studio-media-server/src/imports/{importCoordinator,importService}.ts`
- Test: `studio-media-server/src/imports/__tests__/{importCoordinator,importRecovery}.test.ts`
- Modify: import journal/types as required by the exact orchestration contracts

**Interfaces:** `createImportCoordinator(deps: { db: StudioDatabase; journal: ImportJournal; runner: WorkerRunner; archives: ArchiveClient; originals: OriginalStore; images: ImageValidator; declarations: DeclarationResolver; now: () => number }): ImportCoordinator` supplies `wake(): void`, `cancel(jobId): Promise<void>`, `retry(jobId, key): Promise<ImportSummary>`, `recover(): Promise<void>`, and `close(): Promise<void>`. DeclarationResolver is the required dependency `resolve(jobId: string): Promise<DeclarationResolution>` implemented in task 7; tests may provide a controlled resolver, not a production no-op fallback.

`createImportService(deps: { config: StudioConfig; db: StudioDatabase; uploadGuard: WithUploadGuard; journal: ImportJournal; coordinator: ImportCoordinator; runner: WorkerRunner; originals: OriginalStore; now: () => number }): StudioImportService` supplies `start(submissionId: string, settings: ImportSettings, key: string): Promise<{ import: ImportSummary; replayed: boolean }>`, `get(id: string): ImportSummary | null`, `getForSubmission(id: string): ImportSummary | null`, `retry(id: string, key: string): Promise<ImportSummary>`, `cancel(id: string, key: string): Promise<ImportSummary>`, `capacity(): Promise<ImportCapacity>`, and `close(): Promise<void>`. ImportCapacity combines workers: WorkerCapabilities, originals: OriginalCapacity, activeImports and queuedImports. Cancellation of a completed job returns its unchanged terminal summary; removing retained contributions uses withdrawal.

- [x] **Step 1: Write failing tests** `mixedArchivePublishesOnlyValidImages` and `recoveryReusesValidatedCheckpoints`. A valid image plus corrupt image plus ordinary unsupported file yields one retained image and explicit issue counts. An archive-wide failure after staging yields zero public refs. A worker restart skips previously validated entries. Pin `expect(report.state).toBe('completed_with_issues')`, `expect(report.counts.importedImages).toBe(1)`, and `expect(report.inventoryComplete).toBe(true)` for the mixed fixture; truncated inventory must say false. Confirm one active/four queued jobs and responsive status calls during decoding.
- [x] **Step 2: Run** `npm test -- src/imports/__tests__/importCoordinator.test.ts src/imports/__tests__/importRecovery.test.ts`; expected RED. Use real files/journals with controlled external-runner results; real worker behavior remains covered by test:worker.
- [x] **Step 3: Implement the pipeline.** Claim an attempt before IO; rehash the leased ZIP; inventory; reserve; stream/classify/stage; validate; resolve declarations; stop/confirm workers; publish; release the source lease after job cleanup. Every checkpoint/result compares active attempt and allowed job state. Persist elapsed execution before/after worker phases and across restarts; do not reset it on retry. Entry-local failures are not whole-job retries. Record unprocessed entries/incomplete inventory on interruption, and never expose candidate refs as imported.
- [x] **Step 4: Run workflow tests and full portable studio suite.** Kill at staged-file fsync, validated checkpoint, object rename and final reference transaction; replay must preserve IDs/results/reviews without duplicate refs. Inject a late old-attempt frame and confirm no publication. Invalid source rehash must stop before archive parsing. Expected: all green with no unhandled worker/event promises.
- [x] **Step 5: Commit** `feat: coordinate resumable studio imports and recovery`.

## Task 7: Explicit references, CSV manifests and claim resolution

**Files:**
- Create: `studio-media-server/src/declarations/{declarationTypes,referenceRegistry,manifestParser,resolveClaims}.ts`
- Test: `studio-media-server/src/declarations/__tests__/{referenceRegistry,manifestParser,resolveClaims}.test.ts`
- Modify migration 6, package/lock for csv-parse, and coordinator composition helpers

**Interfaces:** `createReferenceRegistry(db, now): ReferenceRegistry` supplies `register(kind: ReferenceKind, input: { ref: string; name?: string }, key: string): ReferenceResult`, `get(kind, ref): MediaReference | null`, and `list(kind, after: number, limit: number): ReferencePage`. Kind is profile/permission/scene; registration never creates an approved purpose grant.

`parseImportSettings(value: unknown, policy: ArchivePolicy): ImportSettings` validates/canonicalizes the immutable snapshot. `parseManifest(bytes: Uint8Array, policy: ArchivePolicy): ManifestResult` returns bounded rows with row provenance or explicit document/row errors. `resolveEntryClaims(input: ClaimResolutionInput): EntryClaims` combines inventory, default/folder/manifest claims and reference existence. `createDeclarationResolver(deps: { db; references: ReferenceRegistry; policy: ArchivePolicy; originals: OriginalStore }): DeclarationResolver` persists source claims and returns job-level counts/issues without editing reviews.

ClaimResolutionInput contains the entry/header, immutable settings, matching manifest rows, and resolved reference records. EntryClaims contains effectiveProfileRefs, nullable permissionRef/sceneRef, assetRole, source claims/conflicts and requiresReview; it never contains an approved-purpose flag. ManifestResult separates rows and documentErrors/rowErrors with physical row numbers and serialized-byte counts. Folder prefixes match whole path segments, so a mapping for `set` does not apply to `settings`.

- [x] **Step 1: Write failing tests** `blankBaselineDoesNotInheritDefaultProfile`, `folderPrefixesRespectSegmentBoundaries` and `conflictingClaimsRemainUnresolved`, covering strict UTF-8/BOM, quoted CSV paths, duplicate/unknown headers, unknown/missing targets, size/hash disagreement, unknown references, longest folder prefix, manifest/folder conflicts and deliberate blanks. For a baseline row with blank profile under a performer default, pin `expect(claims.effectiveProfileRefs).toEqual([])`, `expect(claims.assetRole).toBe('scene_baseline')` and `expect(claims.permissionRef).toBeNull()`.
- [x] **Step 2: Run** `npm test -- src/declarations/__tests__`; expected RED. Include non-ASCII records whose character count is below 4,096 but UTF-8 byte length is above it, plus 10,001 rows and a 1,048,577-byte manifest.
- [x] **Step 3: Implement migration 6, parser and resolver.** Use columns as an explicit validated schema, never arbitrary property assignment. csv-parse's max_record_size is not sufficient for the byte contract: enforce raw UTF-8 record bytes (excluding its terminal CRLF/LF) too. Accept CRLF/LF and standard CSV quoting; no relaxed column counts or unknown columns. Preserve bounded fully read manifest bytes/checksum even when CSV is invalid; incomplete/oversized bodies retain an explicit archive-backed error and are never applied. [Parser limit semantics](https://csv.js.org/parse/options/max_record_size/)
- [x] **Step 4: Run declarations/coordinator tests, typecheck/lint.** Identical bytes with two photographers/profile declarations must keep two provenance contexts. Creating a missing reference does not silently confirm old claims; explicit review resolves it. Expected: claims never overwrite review or authorize analysis/export.
- [x] **Step 5: Commit** `feat: preserve studio manifest and profile declarations`.

## Task 8: Report projection, revisioned review and acknowledgement

**Files:**
- Create: `studio-media-server/src/review/{importReports,reviewService}.ts`
- Test: `studio-media-server/src/review/__tests__/{importReports,reviewService}.test.ts`
- Modify declaration/action journal SQL and import types

**Interfaces:** `createImportReports(db): ImportReports` supplies `summary(jobId): ImportSummary | null` and `entries(jobId, after: number, limit: number): EntryReportPage`. `createReviewService(deps: { db; references: ReferenceRegistry; now: () => number }): ReviewService` supplies `review(entryId: string, input: ReviewInput, key: string): ReviewResult` and `acknowledge(jobId: string, expectedReportRevision: number, key: string): AcknowledgementResult`. ReviewInput is the exact API body above, with <=100 distinct profileRefs. Keep immutable action results so an old successful review retry returns its original revision even after a newer review exists.

- [x] **Step 1: Write failing tests** `oldKeyReturnsItsOriginalReviewRevision`, `acknowledgementCannotExtendRetirement` and `reportsDistinguishIncompleteAndEmptyImports`, covering stable cursor pages, explicit partial/incomplete/no-supported-images outcomes, hidden unpublished originals, stale revisions, conflicting parallel edits and retries after ZIP retirement. Pin `expect(replayed.review.revision).toBe(1)` after revision 2 exists; a new key with expectedRevision=0 must return conflict rather than overwrite it. Pin `expect(retireAt).toBe(firstAcknowledgedAt + 172_800_000)` after a replay at a later clock time.
- [x] **Step 2: Run** `npm test -- src/review/__tests__`; expected RED. Test that a baseline containing people remains a declaration and no counts are labelled verified unique individuals.
- [x] **Step 3: Implement report/review/ack contracts.** Initial review revision is 0, status pending/conflict; accepted/excluded actions increment it and the job report revision transactionally. Resolved declarations may still await review without implying payload failure. completed_with_issues covers rejected/unsupported/unresolved-reference results and zero supported images; normal directories/valid manifests/recognized OS sidecars are not themselves issues. Acknowledgement requires the current terminal report revision, records its first accepted timestamp once, and cannot reset the retirement window through replay. Clean completion anchors retirement at completion.
- [x] **Step 4: Run report/review/declaration/coordinator tests.** After review changes, source claims/original bytes/photographer remain intact; permission refs still are not purpose grants. New claims/retries never overwrite a confirmed review. Expected: correct counts and bounded pages, no paths/SQL/credentials in errors.
- [x] **Step 5: Commit** `feat: add revisioned studio import review and reports`.

## Task 9: Cancellation, contribution withdrawal and ZIP retention

**Files:**
- Create: `studio-media-server/src/imports/importLifecycle.ts`
- Test: `studio-media-server/src/imports/__tests__/importLifecycle.test.ts`, `studio-media-server/src/originals/__tests__/withdrawal.test.ts`
- Modify import service/coordinator and original-store cleanup operations

**Interfaces:** `createImportLifecycle(deps: { db: StudioDatabase; coordinator: ImportCoordinator; intake: StudioIntake; originals: OriginalStore; reports: ImportReports; uploadGuard: WithUploadGuard; now: () => number }): ImportLifecycle` supplies `withdraw(submissionId: string, key: string): Promise<WithdrawalResult>`, `sweep(): Promise<void>`, `recover(): Promise<void>`, and `close(): Promise<void>`. WithdrawalResult is `{ submissionId: string; importId: string | null; cleanupPending: boolean; replayed: boolean }`. Sweep interval is 60,000 ms, with an injected clock in tests; no original-term scheduler. Pass lifecycle directly to the HTTP import router; keep the dependency graph acyclic.

- [x] **Step 1: Write failing tests** `retirementPreservesImportedOriginals`, `withdrawalPreservesOtherContributions` and `staleWorkersBlockLeaseRelease`, covering queued/running/publishing cancellation, late worker output, stale workers after coordinator SIGKILL, unacknowledged partial imports and acknowledgement replay. Pin `expect(zipState).toBe('retired')` at 48 hours and `expect(liveOriginalRefs).toHaveLength(1)` after withdrawing the other contribution. Withdrawal must remove that contribution's ZIP/candidates/unshared originals and hide its filename/claim payloads. Simulate unlink/fsync failures and assert their charge/lease persists.
- [x] **Step 2: Run** lifecycle/withdrawal tests; expected RED. Race retirement with import admission under the same UUID guard; either the durable lease wins or retirement wins, never both.
- [x] **Step 3: Implement lifecycle.** Invalidate attempts/revoke public contribution visibility first; stop and confirm every relevant worker; then clean candidates, remove only this contribution's refs/pins, and journal last-reference object deletion. Release the source lease once workers/job files permit it, then cancel/delete its source ZIP through intake; explicit withdrawal uses cancelled, not successful-retirement semantics. Never hold SQLite transactions across waits. Release storage charges only after their required process/file cleanup. Withdrawn reports retain minimal IDs/counts/timestamps; hide sensitive payloads immediately and redact filenames, source claims, settings references and review/action payloads after cleanup. Preserve data still needed by another live contribution.
- [x] **Step 4: Run lifecycle, original recovery and coordinator suites.** A blocked cleanup stays visible and retries safely; restart does not serve withdrawn refs, reanimate a retired ZIP, or drop another contribution's data. Explicit withdrawal is the only original-retention action in this milestone.
- [x] **Step 5: Commit** `feat: coordinate studio withdrawal and archive retention`.

## Task 10: HTTP/service integration and operator acceptance

**Files:**
- Create: `studio-media-server/src/http/{importRoutes,mediaReferenceRoutes}.ts`, `studio-media-server/src/http/__tests__/imports.test.ts`, `studio-media-server/scripts/check-import.mjs`
- Modify: `studio-media-server/src/{service.ts,http/app.ts}`, existing HTTP/process fixtures, build/runtime resource packaging, `.env.example`, README
- Create: `docs/manual-testing/2026-10-31-studio-media-import.md`; update roadmap/design/plan status with actual evidence

**Interfaces:** `createImportRoutes(deps: { imports: StudioImportService; lifecycle: ImportLifecycle; reports: ImportReports; reviews: ReviewService }): OperatorRoutes` and `createMediaReferenceRoutes(registry: ReferenceRegistry): OperatorRoutes` implement only the specified routes. OperatorRoutes is `{ handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean> }`. Authentication stays in the existing app dispatcher before either router. All mutations require UUID keys and strict bodies; GET pages enforce after>=0/limit1..100. Extend app dependencies and fixtures explicitly rather than install a production test/no-op import path.

Service order: validate config → own DB/migrate → shared upload guard/intake → originals/policy/journal/references → runner/coordinator/review/lifecycle → reconcile stale workers and file intents → app/listen. Unsupported worker controls leave imports unavailable with leases intact; corrupt storage/config cannot be silently treated as an empty library. Shutdown: stop/abort HTTP → coordinator/lifecycle/workers → original store → intake/verifier → SQLite/ownership. Cleanup runs even when an earlier close fails. The same logic handles failed binds.

- [x] **Step 1: Write failing HTTP/process tests** `allImportRoutesRequireAuthentication`, `rejectedRequestsHaveNoSideEffects` and `retiredSourceStartReplaysItsJob`, covering the complete API table, malicious/unknown JSON fields, stale keys/revisions, same-source replay, unavailable launcher and no downloads. Include import-start versus ZIP DELETE, cancelled/withdrawn pending responses and concurrent review. Pin `expect(unauthorized.status).toBe(401)` and `expect(sideEffectsAfterRejectedRequest).toEqual(sideEffectsBeforeRequest)` for lease/reference/review/reservation counts.
- [x] **Step 2: Run** `npm test -- src/http/__tests__/imports.test.ts src/__tests__/service.test.ts`; expected RED. Preserve all existing intake tests, including idle-upload shutdown and the original allocation/cancellation fix.
- [x] **Step 3: Wire the actual services and implement `node scripts/check-import.mjs`.** Use a disposable workspace/credential and built service, synthetic static JPEG/PNG/WebP plus explicit CSV baseline declarations. Verify end-to-end import/report/review, partial corrupt-image handling, source rehash mismatch, dangerous ZIP rejection, two photographers sharing bytes, cancellation/restart, retirement/withdrawal, API responsiveness and absence of leaked units/files. Never log the secret. Record actual counts/peak RSS/time; do not infer model or studio throughput.
- [x] **Step 4: Run** studio `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test:worker`, and `node scripts/check-import.mjs`. Expected: exit 0, actual containment and native decoder evidence, clean resources afterward. Run `node scripts/check-intake.mjs` against the extended upload lifecycle too. If a supported-host check is blocked, record the exact blocker and leave acceptance pending; a skipped worker check is not a pass.
- [x] **Step 5: Run** repository `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build`. Expected: extension regressions pass with both studio test configurations excluded from jsdom. No extension runtime/catalog behavior is added.
- [x] **Step 6: Document the operator contract and performed checks.** Include exact units/limits, worker prerequisites/unavailable behavior, dependency/native versions/licenses and Unicode checksum, import versus upload/review status, source leases, partial reports, retry/version limitations, manual original retention, 48-hour ZIP policy, and pending UI/model/production controls. Self-review this plan against the spec. The preserved single fresh whole-branch review follows the final task commit/completion; resolve Important/Critical findings with regressions before integration.
- [x] **Step 7: Commit** `feat: complete studio import API and acceptance evidence`.

## Plan self-review

All approved design sections have an owner: job identity/lease and retired upload state (1), actual containment/protocol (2), inventory/path/CRC streaming (3), immutable files/dedup/accounting/publication (4), full static-image decoding (5), durable queue/recovery/visibility (6), explicit declarations (7), reports/revisions/acknowledgement (8), lifecycle/withdrawal/retention (9), and integrated authenticated acceptance (10). Each Review Focus line has a named behavioral test. Shared interfaces are defined before consumers; final publication uses one transaction rather than nested journal calls. Native execution and one final review are preserved. This plan adds no product code or dependencies before owner review.
