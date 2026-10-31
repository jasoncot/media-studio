# Studio Media Resumable Intake Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Receive a registered submission's bytes through authenticated, resumable requests, enforce the 1 GB ceiling and disk reservations, and verify stored length and SHA-256 across interruptions and restarts.

**Architecture:** Keep intake inside `studio-media-server/`, as selected by the owner. Use `@tus/server` for tus core requests, backed by a private file store and an authoritative SQLite offset journal; application routes allocate resources and manage cancellation. A restartable verification loop promotes complete transfers to `bytes_verified`; archive inspection and extraction remain milestone 3.

**Tech Stack:** Node `>=24.18.0 <25`, TypeScript, Node HTTP/SQLite/filesystem/crypto, `@tus/server` **2.4.6**, Vitest. Planning-time `npm view @tus/server version engines license --json` confirmed 2.4.6, Node >=20.19.0, MIT; installation must pin the exact version and lockfile.

**Spec:** The approved [studio proposal](../../proposals/2026-10-30-studio-image-processing-proposal.md), [delivery roadmap, milestone 2](2026-10-30-studio-media-roadmap.md), and owner's choice to keep uploads inside the existing Node service. The [collection-grouping boundary](../../proposals/2026-10-30-studio-collection-grouping-boundary.md) remains unchanged.

## Global Constraints

- A separate private deployment and data directory per studio; retain workspace identity and exclusive process ownership.
- Compressed ZIP size: **1,000,000,000 bytes maximum**. Enforce actual received bytes as well as the registered declaration.
- Concurrent uploads: **one active upload per studio deployment**; allocation, transfer, and verification hold that slot.
- Keep contributions separate from Chat Bridge capture ingestion, catalog storage, and other studios.
- Retain the operator-only, loopback pilot boundary. All upload, status, cancellation, capacity, and tus requests require the existing Bearer credential; only minimal health routes are public.
- Metadata JSON remains limited to **16,384 bytes** and **5,000 ms**. Never pass upload bodies through the JSON reader.
- Receive bytes without archive expansion, image decoding, biometric processing, profile assignment, or model dependencies. A checksum does not establish ZIP validity, permissions, or image safety.
- Use synthetic fixtures for acceptance. General studio intake still requires the roadmap's operational acceptance.

## Review Focus

- A lost allocation response or duplicate final request must reuse the same resource without a second reservation or verification result: tasks 1, 3, and 4.
- A crash between file writes, fsync, SQLite commit, and the HTTP response must preserve every acknowledged offset: tasks 2, 3, and 5.
- Paused uploads, retained completed bytes, failed transfers, and failed cleanup must continue consuming the correct budget: tasks 1, 2, and 5.
- Chunked overflow, malformed offset headers, and slow/disconnected clients must not commit unbounded or ambiguous bytes: tasks 3 and 4.
- Cancellation/expiration racing a PATCH or verification must not delete an open input or release capacity before deletion is durable: tasks 2, 3, and 5.

---

## Implementation decisions

These are engineering defaults for this milestone, not additional owner-supplied capacity requirements.

| Setting | Decision |
| --- | --- |
| PATCH body ceiling | **4,194,304 bytes (4 MiB)**, counted while streaming, including chunked bodies |
| Reserved archive budget | `STUDIO_MEDIA_INTAKE_QUOTA_BYTES`, default **10,737,418,240 bytes (10 GiB)**; safe integer >=1,000,000,000 |
| Filesystem headroom | Leave **1,073,741,824 bytes (1 GiB)** free; check at allocation and before each PATCH; handle write-time ENOSPC separately |
| Incomplete upload lifetime | **604,800,000 ms (seven days) from allocation**, persisted once; a pause retains the active slot |
| Expiry sweep | At startup, before admission, and every **60,000 ms**; expired incomplete resources cannot resume even before the sweep runs |
| Request deadlines | Headers 10,000 ms; PATCH total 120,000 ms and idle 30,000 ms; preserve the JSON reader's separate 5,000-ms deadline |
| Transfer concurrency | Reject a simultaneous mutating operation on the same resource with 409 `upload_busy`; do not build an unbounded request queue |
| Resource lifetime | One upload resource per registered submission; cancellation/expiration leaves a tombstone. A fresh attempt after a terminal failure uses a new submission and registration key |

Keep verified archive bytes in the same private file until explicit operator cancellation. The proposal's suggested 48-hour ZIP cleanup starts after a verified **import**, so it belongs to milestone 3 rather than a transfer timer. Completed archives remain charged to the budget. Byte deduplication is not part of this milestone.

### HTTP contract

All following routes require authentication before body consumption or resource lookup. JSON responses use `Cache-Control: no-store`; tus responses must also be non-cacheable. No route serves archive bytes.

| Method and path | Contract |
| --- | --- |
| `PUT /api/v1/submissions/:id/upload` | JSON `{}` only. Allocate the submission's resource: 201 `{ upload, replayed: false }`; repeat returns 200 `{ upload, replayed: true }` without a new reservation, including after restart or a terminal state |
| `GET /api/v1/submissions/:id/upload` | 200 `{ upload: UploadStatus \| null }`; unknown submission 404 |
| `DELETE /api/v1/submissions/:id/upload` | Cancel and durably remove its retained bytes, including a verified transfer; 204 after cleanup. Repeated cancellation or an unallocated known submission is 204; conflicting live operation 409 |
| `GET /api/v1/intake/capacity` | 200 `IntakeCapacity`; operational metadata, not public health data |
| `OPTIONS /api/v1/uploads` and `OPTIONS /api/v1/uploads/:id` | Authenticated tus capability response; version 1.0.0, maximum total size 1,000,000,000, no extensions advertised |
| `HEAD /api/v1/uploads/:id` | Tus offset and registered total length; incomplete, verifying, and verified resources remain discoverable |
| `PATCH /api/v1/uploads/:id` | Tus core append, maximum 4 MiB per request. Successful 204 reports the durable committed offset |

Creation, cancellation, and expiry use application routes/state. Do not advertise tus Creation, Termination, Expiration, Checksum, Concatenation, or deferred-length extensions. Block tus POST/DELETE and archive GET with 405/404 before delegation. An application-created URL can be supplied to a tus client as `uploadUrl`; client creation fallback must be disabled. [Tus core and extensions](https://tus.io/protocols/resumable-upload), [official client uploadUrl option](https://raw.githubusercontent.com/tus/tus-js-client/main/docs/api.md)

`UploadStatus` has `id`, `submissionId`, `state`, `declaredBytes`, `committedBytes`, `createdAt`, `expiresAt`, `actualSha256: string | null`, `failureCode: string | null`, and `uploadPath` (relative `/api/v1/uploads/:id`). IDs are server UUIDs, numbers are integers, timestamps are epoch milliseconds. Do not return filesystem paths. `IntakeCapacity` has `limitBytes`, `reservedBytes`, `availableBytes` (budget remaining), and `activeUploadId: string | null`; filesystem free space is a separate admission check, not a promise in `availableBytes`.

Use 409 `studio_upload_active`, 409 `upload_busy`, 409 `upload_not_writable`, 507 `intake_quota_exceeded`, and 507 `intake_storage_unavailable` for application admission/storage failures. Unknown upload IDs return 404; cancelled/expired resources return 410 on HEAD/PATCH. Failed/rejected resources cannot resume and return 409 `upload_not_writable`. Tus protocol errors retain their required status/headers; do not require the library to use the application's JSON error envelope.

### Persistence and durability contract

- Add migration 3: drop the old inline-constrained `submissions.state` column and add `studio_uploads`. Preserve submission IDs, sequence, attribution, registration digests, and foreign keys. Public `Submission.state` becomes `awaiting_upload` when no upload exists, otherwise the joined upload state; registration replay returns the submission's current state.
- `UploadState` is `allocating | uploading | verifying | bytes_verified | rejected | failed | deleting | cancelled | expired`. `studio_uploads` stores the status fields except computed `uploadPath`, plus `delete_reason: 'cancelled' | 'expired' | null`. Its `submission_id` is unique and references `submissions(id)`; `committed_bytes` is constrained to 0..declared_bytes. Add a partial unique index on a constant for states allocating/uploading/verifying.
- Reserve the **entire declared length** in one SQLite transaction before creating a file. Sum reservations for every state except cancelled/expired, including deleting/rejected/failed/bytes_verified. Check replay before active-slot and quota checks. Reject lowering the configured quota below existing reservations at startup.
- Store bytes at `<dataDirectory>/intake/<server-uuid>.bin`; private directory 0700, files 0600. Fsync the data-directory parent after first creating intake; require working directory fsync rather than silently weakening durability. Reject symlinked/non-regular paths and unexpected directory entries at startup; never remove unknown files automatically. Use exclusive creation and no-follow opens. Retain the established operator-controlled filesystem boundary.
- Allocation ordering: commit allocating row/reservation; exclusively create and fsync the empty file; fsync its parent directory; commit uploading state; then respond. Recovery finishes an interrupted allocation with no acknowledged bytes; an unexpectedly nonempty allocating file becomes failed rather than being silently overwritten.
- PATCH ordering: acquire the per-resource operation guard; verify state and exact offset; stream bounded bytes at that offset; fsync the file; commit the new offset (and verifying state when it reaches declaredBytes); only then return a success offset. Handle partial filesystem writes correctly. SQLite must never be held open across an awaited file operation.
- On rejected/aborted chunks before the offset commit, truncate and fsync back to the previous committed offset before allowing another append. After commit, retain the offset even if the response is lost; HEAD resolves that ambiguity. If rollback cannot complete, mark the resource failed and retain its reservation. On restart, truncate a longer uploading file to its SQLite offset. A missing/shorter acknowledged file becomes failed; never invent a lower resumable offset or recreate acknowledged bytes.
- Final offset commit durably schedules verification through `state='verifying'`, independent of callback delivery. A serialized, restartable loop streams SHA-256 over exactly declaredBytes, rechecks file length, and compares an optional registered hash. Commit bytes_verified plus actualSha256, or rejected with `sha256_mismatch`. Without a declared hash, the digest records the stored bytes; it does not prove equality to the contributor's original file.
- Verified bytes are immutable to PATCH. A zero-length PATCH at the full offset can succeed without another job; an old final PATCH offset returns 409. A complete transfer may still show verifying after its final 204; clients poll the JSON status before describing verification as complete.
- Cancellation/expiry first takes the same per-resource guard and commits deleting plus its reason. Unlink the file (ENOENT is safe), fsync the parent, and only then commit cancelled/expired and release the reservation. Recovery retries deleting rows. A failed unlink retains the reservation. Expiry applies only to allocating/uploading; verified bytes are not abandoned uploads.
- Before listen/readiness, recover allocations, offsets, deletion intents, expiration, and verification scheduling under exclusive studio ownership. All non-deleted known files must be regular files; verify sizes against their durable states. A failed resource remains visible for operator cleanup, and never claims byte verification. Unknown files or unsafe paths stop startup.

### Files and responsibilities

| File | Responsibility |
| --- | --- |
| `src/intake/intakeTypes.ts` | Persistent/public types, constants, journal/service interfaces |
| `src/intake/uploadJournal.ts` | Atomic admission, offsets, transitions, reservation accounting |
| `src/intake/intakeFiles.ts` | Private paths, bounded writes, fsync, hashing, deletion |
| `src/intake/intakeService.ts` | Operation guards, admission/recovery/cancellation/expiry and close |
| `src/intake/uploadTransfer.ts` | Durable append and rejected-chunk rollback |
| `src/intake/uploadVerification.ts` | Serialized durable verification loop |
| `src/http/uploadRoutes.ts` | Application upload routes and request bounds |
| `src/http/tusAdapter.ts` | Core tus adapter over the intake service; no file read method |
| Existing storage/config/registry/app/service files | Migration, configuration, truthful state reads, dispatch, startup/shutdown |

Paths above are relative to `studio-media-server/`. Match the existing focused modules and test fixtures. All exported functions need explicit return types; retain type-only imports and handled promise rejections.

## Task 1: Durable upload journal and capacity accounting

**Files:**
- Create: `studio-media-server/src/intake/{intakeTypes,uploadJournal}.ts`
- Modify: `studio-media-server/src/{config.ts,service.ts,storage/migrations.ts,submissions/submissionTypes.ts,submissions/registry.ts}`
- Test: `studio-media-server/src/intake/__tests__/uploadJournal.test.ts`
- Modify tests: `studio-media-server/src/{__tests__/config.test.ts,__tests__/fixtures.ts,storage/__tests__/database.test.ts,submissions/__tests__/registry.test.ts}`

**Interfaces:**
- `StudioConfig` adds `intakeQuotaBytes: number`; `parseStudioConfig` implements the environment default/validation above. Update existing explicit fixtures and `startStudioService`'s configuration round trip.
- `UploadRecord` is `UploadStatus` without uploadPath, plus `deleteReason` and internal `declaredSha256`; `UploadChange` permits state, committedBytes, actualSha256, failureCode, and deleteReason changes.
- `createUploadJournal(db: StudioDatabase, now: () => number): UploadJournal` produces `reserve(submissionId: string, quotaBytes: number): { record: UploadRecord; replayed: boolean }`, `get(id: string): UploadRecord | null`, `getForSubmission(id: string): UploadRecord | null`, `list(): UploadRecord[]`, `capacity(limitBytes: number): IntakeCapacity`, and `transition(id: string, expected: readonly UploadState[], change: UploadChange): UploadRecord`. Transitions compare expected state inside their transaction; invariant violations never partially commit.

- [x] **Step 1: Write failing tests named `preservesExistingSubmissionAndReplayThroughMigration`, `reservesOneFullDeclaredLength`, and `replaysBeforeCheckingAnotherActiveUpload`.** Assert legacy IDs/seq/digest/foreign keys survive v3; awaiting_upload changes to uploading through the join; the same submission consumes one reservation; a second submission returns studio_upload_active. Add quota exact-boundary/overflow, terminal cleanup release, failed/deleting/verified reservation retention, invalid quota config, and capacity rejecting a limit below current reservations. For a 1,000,000,000-byte declaration, pin `expect(journal.capacity(10_737_418_240).reservedBytes).toBe(1_000_000_000)` and `expect(replay.record.id).toBe(first.record.id)`. Use declared lengths for these tests; do not create gigabyte fixtures.
- [x] **Step 2: Run the targeted tests and observe assertion/import failures.** Run from `studio-media-server/`: `npm test -- src/intake/__tests__/uploadJournal.test.ts src/storage/__tests__/database.test.ts src/submissions/__tests__/registry.test.ts src/__tests__/config.test.ts`.
- [x] **Step 3: Implement migration, types, journal, configuration, and joined registry reads.** Keep registration request normalization and stable keys unchanged. Enforce total-budget arithmetic without unsafe integer addition; preserve bootstrap migration atomicity and process ownership.
- [x] **Step 4: Run the same tests, then `npm run typecheck`.** Expected: PASS, with all previous registry assertions still passing where no upload exists.
- [x] **Step 5: Commit:** `feat: add studio upload journal and capacity reservations`.

## Task 2: Private files, allocation, cancellation, and restart recovery

**Files:**
- Create: `studio-media-server/src/intake/{intakeFiles,intakeService}.ts`
- Test: `studio-media-server/src/intake/__tests__/{intakeFiles,intakeService}.test.ts`
- Modify: `studio-media-server/src/intake/intakeTypes.ts`

**Interfaces:**
- `openIntakeFiles(dataDirectory: string): Promise<IntakeFiles>` produces `create(id: string): Promise<void>`, `size(id: string): Promise<number | null>`, `listIds(): Promise<string[]>`, `freeBytes(): Promise<bigint>`, `appendAndSync(id: string, offset: number, source: Readable, maxBytes: number, signal: AbortSignal): Promise<number>`, `truncateAndSync(id: string, offset: number): Promise<void>`, `sha256(id: string, signal: AbortSignal): Promise<string>`, and `removeAndSync(id: string): Promise<void>`. appendAndSync returns the resulting file offset, without changing SQLite.
- `openStudioIntake(deps: { config: StudioConfig; db: StudioDatabase; now: () => number }): Promise<StudioIntake>` recovers before returning. `StudioIntake` exposes `ensureUpload(submissionId: string): Promise<{ upload: UploadStatus; replayed: boolean }>`, `getUpload(submissionId: string): UploadStatus | null`, `getResumableUpload(uploadId: string): UploadStatus`, `getCapacity(): IntakeCapacity`, `cancel(submissionId: string): Promise<void>`, `expire(): Promise<void>`, and `close(): Promise<void>`. getResumableUpload uses the injected clock and applies the HEAD/PATCH state/expiry errors without resetting or releasing a resource; getUpload returns JSON status by submission ID. Task 3 adds append/verification to this same service, not another owner.
- `WithUploadGuard = <T>(id: string, work: () => Promise<T>) => Promise<T>` is the service-owned, fail-fast resource guard used by transfer, verification, cancellation, and expiration. A busy expiry sweep skips the record until the next sweep; a client mutation receives upload_busy.

- [x] **Step 1: Write failing allocation/recovery tests.** Assert the file is private, the public path is relative, no contributor label becomes a path, and retry after a lost response reuses ID/bytes/reservation. Construct allocating, longer-than-offset, missing/short acknowledged file, deleting, expired, and unknown-file fixtures; assert each recovery behavior in the durability contract. In the interrupted-append fixture with committedBytes=3 and file length 5, pin `expect(await files.size(upload.id)).toBe(3)` after recovery. Check symlinks, non-regular files, unexpected entries, UUID path validation, disk headroom, lowered-quota startup rejection, and cleanup failure retaining quota. Drive seven-day expiry with an injected clock rather than waiting.
- [x] **Step 2: Run `npm test -- src/intake/__tests__/intakeFiles.test.ts src/intake/__tests__/intakeService.test.ts` and confirm failures describe missing behavior.**
- [x] **Step 3: Implement files and the allocation/recovery/cancellation service.** Admission checks both the journal budget and real filesystem space: available bytes must cover new declared bytes, outstanding unwritten reservations, and the 1 GiB headroom. Do not count already-written retained files twice against free space. Use bigint filesystem arithmetic. Serialize each resource's mutations with a guard released in finally; mutation collision returns upload_busy. Expiry and cancellation use the same deletion journal; close stops the sweep and awaits cleanup without closing the shared database.
- [x] **Step 4: Run both test files and typecheck.** Expected: PASS; every simulated crash leaves a recoverable state or an explicit failed record, with no silent reset of acknowledged bytes.
- [x] **Step 5: Commit:** `feat: add private studio upload storage and recovery`.

## Task 3: Durable streaming append and restartable byte verification

**Files:**
- Create: `studio-media-server/src/intake/{uploadTransfer,uploadVerification}.ts`
- Test: `studio-media-server/src/intake/__tests__/{uploadTransfer,uploadVerification}.test.ts`
- Modify: `studio-media-server/src/intake/{intakeTypes,intakeService}.ts`

**Interfaces:**
- `StudioIntake.append(uploadId: string, offset: number, source: Readable, signal: AbortSignal): Promise<number>` is the adapter-facing operation. Combine the request signal with intake's shutdown signal; source errors also abort the append. Check cancellation again after fsync and immediately before the synchronous SQLite offset transaction.
- `appendUpload(deps: { journal: UploadJournal; files: IntakeFiles; now: () => number; signal: AbortSignal }, id: string, offset: number, source: Readable): Promise<number>` runs under the service's resource guard and implements the exact write/fsync/commit ordering above.
- `createUploadVerifier(deps: { journal: UploadJournal; files: IntakeFiles; withUploadGuard: WithUploadGuard }): UploadVerifier` produces `wake(): void` and `close(): Promise<void>`. Coalesce wakes, scan durable verifying rows, and catch/record failures. Its close aborts an in-progress hash and awaits the loop. The service wakes verification after startup recovery and every guard release, so a busy scan cannot lose work. Never launch an untracked event-handler promise.

- [x] **Step 1: Write failing append tests for a short transfer, exact completion, wrong offset, empty PATCH, full-offset replay, oversized/chunked body, early disconnect, ENOSPC, partial filesystem writes, and fsync failure.** Assert failed requests retain the previous committed offset/file prefix; rollback failure marks failed and keeps the reservation. A complete fsynced transfer commits verifying with its final offset atomically. Concurrent mutation returns upload_busy.
- [x] **Step 2: Write failing verification tests.** Assert correct/absent declared hashes reach bytes_verified with an actual lowercase digest; mismatch reaches rejected/sha256_mismatch. Stream arbitrary synthetic bytes successfully while asserting no ZIP-valid/imported label. For the three-byte fixture `abc`, pin `expect(status.actualSha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')` and `expect(status.state).toBe('bytes_verified')`. Restart a verifying row; repeated wakes and final PATCH replay must leave one stable result. Assert cancellation cannot unlink a file while its verifier holds the resource guard and shutdown abort leaves verifying eligible for restart.
- [x] **Step 3: Run `npm test -- src/intake/__tests__/uploadTransfer.test.ts src/intake/__tests__/uploadVerification.test.ts` and confirm the intended failures.**
- [x] **Step 4: Implement bounded streaming, rollback, final state commit, and verification.** Check total remaining length and per-request 4 MiB ceiling while reading; never buffer an archive or silently truncate overflow. Filesystem errors do not produce a success offset. Recover verification by scanning persisted state, not relying solely on tus finish events. Closing stops new appends, aborts streams/hash reads, and awaits their settled operations before the database can close.
- [x] **Step 5: Run all intake tests and typecheck.** Expected: PASS, without unhandled rejections or whole-file buffers.
- [x] **Step 6: Commit:** `feat: add durable resumable transfer and byte verification`.

## Task 4: Authenticated tus core integration in the existing HTTP service

**Files:**
- Create: `studio-media-server/src/http/{tusAdapter,uploadRoutes}.ts`
- Test: `studio-media-server/src/http/__tests__/uploads.test.ts`
- Modify: `studio-media-server/src/{http/app.ts,service.ts}`, `studio-media-server/src/http/__tests__/api.test.ts`, `studio-media-server/package.json`, `studio-media-server/package-lock.json`

**Interfaces:**
- `createTusAdapter(intake: StudioIntake): { handle(request: IncomingMessage, response: ServerResponse): Promise<void> }` wraps `@tus/server` and a custom `DataStore`. getUpload converts intake.getResumableUpload into the library's Upload with committedBytes/declaredBytes; write delegates to intake.append; extensions is empty; there is no read method. Configure a fail-fast tus Locker implementing the pinned library's exported Locker/Lock types, returning 409 upload_busy instead of using the default waiting locker. The service guard still protects file writes against cancellation, expiry, and verification. Bridge the original Node request's AbortSignal into DataStore.write with a per-request AsyncLocalStorage context: abort on request error/aborted, deadline, or premature response close, and remove listeners in finally. Do not treat the request's normal close after complete receipt as cancellation; do not rely on the library's proxy stream alone to identify aborts.
- `createUploadRoutes(intake: StudioIntake): { handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean> }` returns true after responding to a supported application/tus route. App dispatch authenticates first, then invokes this router before the existing metadata routes. Add required `intake: StudioIntake` to createStudioApplication dependencies; update HTTP fixtures to own/close it.
- `@tus/server` 2.4.6 exposes `Server.handle(IncomingMessage, ServerResponse)` for Node HTTP, with Request/Response-based hooks internally. Do not copy v1 hook signatures. Set allowedOrigins to an empty array and disable forwarded-host trust; do not register a tus GET handler. [Official server API](https://raw.githubusercontent.com/tus/tus-node-server/main/packages/server/README.md), [Node adapter](https://raw.githubusercontent.com/tus/tus-node-server/main/packages/server/src/server.ts)

- [x] **Step 1: Write failing wire tests for PUT/HEAD/PATCH/resume/status/cancel/capacity.** Use actual loopback requests with test credentials. Assert length 1,000,000,000 is accepted as a declaration, 1,000,000,001 is rejected, PATCH is capped at 4 MiB, final offset and JSON verification state agree, and completed bytes stay charged. After the `abc` PATCH, pin `expect(response.status).toBe(204)` and `expect(response.headers.get('upload-offset')).toBe('3')`; malformed old offset retry must return 409. Repeat PUT after losing its first response, and replay an old final offset. Add unauthenticated HEAD/PATCH/OPTIONS/status/cancel, query/cookie credentials, foreign IDs, encoded separators, unknown fields, and unsupported method tests; no rejected request changes files, offset, or quota.
- [x] **Step 2: Add raw HTTP tests for malformed numeric headers, duplicate offset headers, compressed bodies, chunked overflow, content-length mismatch/disconnect, slow idle body, and concurrent PATCH/cancel.** Require a single canonical nonnegative decimal offset within registered length, tus-resumable 1.0.0, offset+octet-stream, and no content encoding other than identity. Strictly validate before delegation rather than inherit parseInt acceptance. Assert deadline/overflow requests close without committing the partial chunk, GET cannot download bytes, no permissive CORS headers appear, and health stays minimal.
- [x] **Step 3: Run `npm test -- src/http/__tests__/uploads.test.ts src/http/__tests__/api.test.ts` and observe the intended route failures.**
- [x] **Step 4: Install `@tus/server@2.4.6` with `--save-exact`; implement the adapter, application routes, request limits, and service wiring.** Open intake before constructing the app and close it before the database. Await the library handler in existing pending-operation tracking. Use its DataStore API without the default file-size-as-offset backend; the SQLite journal remains authoritative. Enforce deadlines on the original Node stream, release listeners/timers in finally, preserve metadata route body limits, and close error responses without leaking paths or credentials. Expand the old “no upload routes” regression to assert only the newly supported methods; catalog ingestion remains unavailable.
- [x] **Step 5: Run HTTP tests, all intake tests, typecheck, and lint.** Expected: PASS, including the existing metadata API suite and bounded shutdown behavior.
- [x] **Step 6: Commit:** `feat: integrate authenticated tus uploads in studio service`.

## Task 5: Process lifecycle and operator acceptance

**Files:**
- Modify: `studio-media-server/src/service.ts`, `studio-media-server/src/__tests__/service.test.ts`, `studio-media-server/.env.example`, `studio-media-server/README.md`
- Create: `studio-media-server/scripts/check-intake.mjs`, `docs/manual-testing/2026-10-30-studio-media-intake.md`
- Modify: `docs/superpowers/plans/2026-10-30-studio-media-roadmap.md`

**Interfaces:**
- `startStudioService` opens database → journal/files/intake recovery → app → listen. Shutdown stops/aborts HTTP → closes intake/verifier/sweep → closes SQLite/releases ownership. Failure cleanup follows the same ownership order and runs every cleanup even if a prior one throws. Existing ready/error stdout contracts remain unchanged.
- `scripts/check-intake.mjs` is an operator acceptance command, `node scripts/check-intake.mjs`, that builds no production data assumptions: use a disposable workspace, generated credential, actual built service child, and a streamed synthetic ZIP exactly 1,000,000,000 bytes long. Always clean up its workspace/children. Print measured checks and resource observations, never the secret.

- [x] **Step 1: Write failing process tests.** Stop after an acknowledged chunk, restart, HEAD the same offset, and finish with the correct digest. Kill at barriers after writing an uncommitted tail, after fsync/before offset commit, after offset commit/before response, and while verifying; assert the durability contract on reopen. In the after-commit/lost-response fixture, pin `expect(restartedHead.headers.get('upload-offset')).toBe(String(committedBytes))` and `expect(restartedStatus.id).toBe(originalStatus.id)`. Use test-only child instrumentation with synchronous barrier writes (writeSync), not production fault switches. Test deletion recovery, expired admission, bind failure cleanup, repeated close, idle PATCH shutdown, and a second studio/process attempting the same directory.
- [x] **Step 2: Run `npm test -- src/__tests__/service.test.ts` and confirm the new failures.**
- [x] **Step 3: Wire lifecycle and implement the acceptance command.** For the synthetic maximum-size transfer, stop/resume mid-upload and restart the service before completion; assert exactly 1,000,000,000 committed bytes, the expected digest, retained reservation, cancellation releasing it, and rejection of a one-byte-over-limit declaration. Record elapsed time and peak child RSS as observations, not throughput promises. Keep ordinary unit tests small; the gigabyte check runs explicitly.
- [x] **Step 4: Run the studio suite, typecheck, lint, build, and `node scripts/check-intake.mjs` from `studio-media-server/`.** Expected: all commands exit 0; acceptance confirms real maximum-size interrupt/restart/resume without loading the archive into memory. Record actual evidence; if the environment prevents a check, state the blocker and leave it pending.
- [x] **Step 5: Run repository `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build`.** Expected: extension checks pass with studio tests still isolated from jsdom. The independent whole-branch review follows this task's commit/completion, using the preserved native execution method; resolve findings and rerun affected checks before integration.
- [x] **Step 6: Update operator documentation and acceptance evidence.** Document all routes, exact byte units/defaults, quota versus free-space checks, resource tombstones/new-submission retries, expiry, verification status, no downloads, startup failure recovery, and the current filesystem boundary. Mark ZIP validation/extraction, actual photographer/browser intake, HTTPS/roles/permissions, deployment/backups, scene models, and grouping implementation pending their own milestones. Record dependency version/license and checks actually run. Mark milestone 2 implemented only after these checks pass.
- [x] **Step 7: Commit:** `feat: complete studio intake lifecycle and operator acceptance`.

## Planning self-review

The approved milestone-2 requirements map to tasks 1–5: registration linkage and single-studio capacity (1), private storage/recovery/deletion (2), bounded transfer and duplicate-safe verification (3), authenticated resumable wire behavior (4), and process/max-size acceptance (5). The five Review Focus conditions have explicit tests. Later archive/image/permission/baseline/model work is named as later scope rather than implied by bytes_verified. All five tasks and the selected single independent review are complete. Its allocation/cancellation finding was fixed with two RED→GREEN regressions and the full studio suite; the [acceptance record](../../manual-testing/2026-10-30-studio-media-intake.md) records the deferred header-timing Minor and operating boundaries.
