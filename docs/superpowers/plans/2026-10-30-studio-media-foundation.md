# Studio Media Workspace and Submission Registry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an isolated operator API that durably registers a studio's projects, photographers, and intended image submissions without admitting image bytes yet.

**Architecture:** Add a sibling `studio-media-server/` package with a single studio identity, an independently owned SQLite database, and authenticated Node HTTP routes. Submissions remain `awaiting_upload`; later intake work consumes these stable references. This package has no runtime dependency on Chat Bridge capture ingestion or the catalog database.

**Tech Stack:** Node `>=24.18.0 <25`, TypeScript, built-in `node:http` and `node:sqlite`, Vitest, ESLint, and esbuild. Use the tooling versions already pinned in `catalog-server/package.json` when creating the new package and lockfile; do not silently substitute newer majors.

**Spec:** The approved [studio proposal](../../proposals/2026-10-30-studio-image-processing-proposal.md), limited to milestone 1 in the [delivery roadmap](2026-10-30-studio-media-roadmap.md). Read the [background addendum](../../proposals/2026-10-30-studio-background-similarity-proposal.md) and [grouping boundary](../../proposals/2026-10-30-studio-collection-grouping-boundary.md) to preserve separation, not to implement those features.

## Global Constraints

- Operate a separate private deployment for each studio.
- The ZIP ceiling is **1,000,000,000 bytes**. In this milestone, validate `declaredBytes`; actual upload enforcement belongs to milestone 2 and must not be represented as implemented here.
- Preserve photographer/submission provenance independently of later byte deduplication or person-group metadata.
- No Chat Bridge capture admission, external image fetching, catalog-volume reuse, image decoding, grouping inference, or model dependencies in this milestone.
- Keep originals immutable in later milestones; this milestone writes metadata only.
- Apply `STYLE_GUIDE.md`: two-space indentation, type-only imports, typed exported functions, narrowed `unknown`, and handled promise rejections.
- Use the new package's own build/test/lint/typecheck commands. Keep its Node tests out of the root extension's jsdom test discovery.

## Review Focus

- A configured studio ID changes while reusing a volume: startup must fail without rebinding the stored workspace. Covered in Task 1.
- A request retries after the response is lost: the same idempotency key and normalized input return the same submission; conflicting input returns 409. Covered in Task 2.
- Labels resemble paths or contain control characters, and request bodies contain server-owned fields: display labels never select disk paths; invalid or unknown fields are rejected. Covered in Tasks 2–3.
- A client is unauthenticated, exceeds the body limit, or stalls during shutdown: no metadata writes, secret disclosure, unbounded buffering, or late writes after closing. Covered in Task 3.
- A process exits or is killed while owning a volume: committed rows survive and another process can acquire ownership afterward. Covered in Task 4.

---

## Milestone-specific engineering decisions

These are choices made by this plan for review, rather than additional claims about the approved proposal:

- The first service is loopback-only and operator-only; a participant portal and its role/session system come later. Do not expose this bootstrap API as the production photographer interface.
- Require `STUDIO_MEDIA_STUDIO_ID` as a canonical UUID and `STUDIO_MEDIA_ADMIN_SECRET` as a secret of at least 32 UTF-8 bytes. Execution ruling: the secret must also be printable non-space ASCII so it can be sent as the literal HTTP Bearer credential. Require an absolute `STUDIO_MEDIA_DATA_DIRECTORY`.
- Default bind is `127.0.0.1:8792`; allow `::1` and port 0 for isolated startup tests. Reject non-loopback bind hosts in this milestone.
- Limit JSON bodies to **16,384 bytes**, body-read time to **5,000 ms**, and labels to **128 Unicode code points after trimming**. Reject C0/DEL control characters in the raw label before trimming, and reject an empty result.
- New submission inputs require a project, photographer, display name, and integer `declaredBytes` in `[1, 1_000_000_000]`. An optional `declaredSha256` must be 64 lowercase hexadecimal characters and remains explicitly unverified.
- UUIDs and `sourceKind='studio_contribution'` are server-owned. Every new submission starts in `state='awaiting_upload'`.
- Submission-list pages use ascending insertion sequence, a non-negative safe-integer `after` cursor, and `limit` in `[1,100]` with default 100. A full page returns the last sequence as `nextAfter`; a shorter page returns null. An extra empty page is permitted at an exact boundary.

## File map

All paths below are new unless marked otherwise. No catalog runtime file changes are planned.

| Files | Responsibility |
| --- | --- |
| `studio-media-server/package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.mjs` | Independent Node package and checks |
| `studio-media-server/src/config.ts` | Environment parsing and operator-only transport limits |
| `studio-media-server/src/storage/storageTypes.ts`, `sqliteRuntime.ts`, `ownership.ts`, `migrations.ts`, `database.ts` | Workspace identity, schema, transactions, and process ownership |
| `studio-media-server/src/errors.ts` | Typed domain errors with stable HTTP-safe codes |
| `studio-media-server/src/submissions/submissionTypes.ts`, `validation.ts`, `registry.ts` | Photographer/project/submission metadata and idempotency |
| `studio-media-server/src/http/auth.ts`, `body.ts`, `app.ts` | Operator authentication, bounded JSON, routing, and HTTP shutdown |
| `studio-media-server/src/service.ts`, `main.ts`, `scripts/build.mjs` | Service ownership, executable entry point, and production bundle |
| `studio-media-server/src/__tests__/fixtures.ts` and task-listed tests | Independent temporary workspaces and observable behavior checks |
| `studio-media-server/.env.example`, `README.md` | Bootstrap operation and explicit limits of this milestone |
| `.gitignore` — modify | Ignore service data/build output and allow its example environment file |
| `vite.config.ts` — modify | Add `**/studio-media-server/**` to the existing root test exclusion list |
| `docs/manual-testing/2026-10-30-studio-media-foundation.md` | Record actual checks; leave unperformed live checks pending |

## Task 1: Isolated workspace storage and configuration

**Files:** Create the package/tooling files, `src/config.ts`, the five `src/storage/` files above, `src/__tests__/fixtures.ts`, `src/__tests__/config.test.ts`, and `src/storage/__tests__/database.test.ts`. Modify `.gitignore` and `vite.config.ts` as listed above.

**Interfaces:**

- `parseStudioConfig(env: NodeJS.ProcessEnv): StudioConfig` in `src/config.ts`; `StudioConfig` has `studioId`, `dataDirectory`, `adminSecret`, `host`, and `port`.
- `openStudioDatabase(config: Pick<StudioConfig, 'studioId' | 'dataDirectory'>): Promise<StudioDatabase>` in `src/storage/database.ts`.
- `StudioDatabase` in `src/storage/storageTypes.ts` exposes `readonly studioId`, `readonly connection: DatabaseSync`, `transaction<T>(work: () => T): T`, and `close(): Promise<void>`.
- `acquireStudioOwnership(directory: string): () => void` in `src/storage/ownership.ts`.
- `applyStudioMigrations(connection: DatabaseSync, steps?: readonly StudioMigration[]): void` in `src/storage/migrations.ts`; `StudioMigration` has `version: number` and `sql: string`.
- Test helper `workspaceFixture(): Promise<{ config: StudioConfig; db: StudioDatabase; directory: string; reopen: () => Promise<StudioDatabase> }>` in `src/__tests__/fixtures.ts`. It registers cleanup of every opened database and the temporary directory.

- [ ] **Step 1: Establish the independent test harness.** Create the package/tooling files using the catalog package as a formatting/toolchain reference, with scripts `test` (`vitest run`), `typecheck` (`tsc --noEmit`), `lint` (`eslint --config eslint.config.mjs src`), and `build` (`node scripts/build.mjs`). Set the engine range above, configure Vitest for Node and `src/**/__tests__/*.test.ts`, and typecheck source/tests with strict settings. Add the root exclusions before creating Node tests. Generate the new package lockfile and install only this package's development tooling; no application/model dependency is needed.

- [ ] **Step 2: Write the failing workspace/configuration tests.** Use independent temporary directories and the following assertions, not the production catalog volume:

```ts
expect(() => parseStudioConfig({})).toThrow('studio_id_required');
expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_BIND_HOST: '0.0.0.0' }))
  .toThrow('loopback_bind_required');
expect(db.studioId).toBe(config.studioId);
await expect(openStudioDatabase({ ...config, studioId: otherStudioId }))
  .rejects.toThrow('data_directory_owned'); // first owner is still active
await db.close();
await expect(openStudioDatabase({ ...config, studioId: otherStudioId }))
  .rejects.toThrow('studio_identity_mismatch');
```

Also assert rejection of short secrets, relative or symlinked data roots, symlinked database directories/files, invalid UUIDs/ports, and a data root containing `db/catalog.sqlite`; compare the catalog marker bytes before/after rejection. Verify `journal_mode=wal`, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`, transaction rollback, nested-transaction rejection, failed migration rollback, and idempotent close. `validEnvironment` and `otherStudioId` are non-secret test fixtures created in these test files.

- [ ] **Step 3: Run the new tests to establish the failure.** Run `npm --prefix studio-media-server test -- src/__tests__/config.test.ts src/storage/__tests__/database.test.ts`. Expect missing configuration/database exports or modules; do not accept a test-harness or dependency-install failure as the red result.

- [ ] **Step 4: Implement configuration and owned storage.** Implement the interfaces above. Use `dataDirectory/db/studio.sqlite`, a separate `dataDirectory/db/ownership.sqlite` lifetime lock, transactional migrations, and a singleton workspace row bound to the configured studio UUID. Reject symlinked roots, database directories, or database files; check the catalog marker before creating/opening studio files. Preserve the catalog's ownership/WAL pattern without importing its runtime modules; `catalog-server/src/storage/database.ts`, `ownership.ts`, and `sqliteRuntime.ts` are read-only references. Release ownership on every failed open path. Reject a database newer than supported migrations.

- [ ] **Step 5: Verify the storage slice.** Rerun the Step 3 command, then `npm --prefix studio-media-server run typecheck` and `npm --prefix studio-media-server run lint`. Expected: all new cases pass and checks exit 0. Confirm the root Vitest exclusion covers the new package without excluding any existing extension tests.

- [ ] **Step 6: Commit this slice.** Stage only the Task 1 files and the two root configuration changes; commit as `feat: add isolated studio media workspace`.

## Task 2: Photographer, project, and submission registry

**Files:** Create `src/errors.ts`, `src/submissions/submissionTypes.ts`, `validation.ts`, `registry.ts`, and `src/submissions/__tests__/registry.test.ts`; modify `src/storage/migrations.ts`.

**Interfaces:**

- `StudioError` in `src/errors.ts` carries `status: number` and `code: string`; return stable codes rather than database messages.
- Types in `submissionTypes.ts`: `Photographer { id; name; createdAt }`, `StudioProject { id; name; createdAt }`, and `Submission { id; seq; projectId; photographerId; name; declaredBytes; declaredSha256: string | null; sourceKind: 'studio_contribution'; state: 'awaiting_upload'; createdAt }`. IDs/names are strings, sequence/bytes/timestamps are numbers.
- `CreateSubmissionInput { projectId: string; photographerId: string; name: string; declaredBytes: number; declaredSha256?: string }`.
- `parseCreateSubmission(value: unknown): CreateSubmissionInput` and `parseDisplayName(value: unknown): string` in `validation.ts`; reject unknown submission fields and apply the milestone limits.
- `createStudioRegistry(db: StudioDatabase, now: () => number): StudioRegistry` in `registry.ts`.
- `StudioRegistry` exposes `createPhotographer(name: string): Photographer`, `createProject(name: string): StudioProject`, `createSubmission(input: CreateSubmissionInput, idempotencyKey: string): { submission: Submission; replayed: boolean }`, `getSubmission(id: string): Submission | null`, and `listSubmissions(after: number, limit: number): { items: Submission[]; nextAfter: number | null }`.

- [ ] **Step 1: Write failing observable registry tests.** Construct photographer/project records in each fixture. Use separate rows even when two photographers have identical names. Assert these cases:

```ts
const accepted = registry.createSubmission({ ...input, declaredBytes: 1_000_000_000 }, key);
expect(accepted.submission).toMatchObject({
  sourceKind: 'studio_contribution', state: 'awaiting_upload', declaredBytes: 1_000_000_000,
});
expect(registry.createSubmission(inputForAccepted, key))
  .toEqual({ submission: accepted.submission, replayed: true });
expect(() => registry.createSubmission({ ...inputForAccepted, name: 'different' }, key))
  .toThrow('idempotency_conflict');
expect(() => parseCreateSubmission({ ...input, declaredBytes: 1_000_000_001 }))
  .toThrow('invalid_declared_bytes');
expect(() => parseCreateSubmission({ ...input, sourceKind: 'catalog_capture' }))
  .toThrow('unknown_submission_field');
```

`inputForAccepted` is the exact normalized request used for the accepted result. Also assert zero/negative/fractional/unsafe sizes, invalid hashes, unknown project/photographer references, invalid idempotency UUIDs, control characters, 129-code-point names, and trimming. A path-looking display label remains text and creates no file. Reopen the fixture and verify original IDs, credits, unverified declared hash, replay behavior, and stable cursor pages with no skipped/duplicated rows.

- [ ] **Step 2: Establish the red result.** Run `npm --prefix studio-media-server test -- src/submissions/__tests__/registry.test.ts`; expect missing registry/validation exports.

- [ ] **Step 3: Implement the registry and its migration.** Add a migration for photographers, projects, submissions with an ascending integer sequence and unique UUID, and submission idempotency. Keep foreign keys and the fixed source/state values in the schema. Normalize/validate input before computing a deterministic request digest. Within one transaction, look up the idempotency key, reject a different digest with 409, or create both the submission and replay record. Missing project/photographer references return 404 with `project_not_found`/`photographer_not_found`. Invalid inputs return 400; conflicting replay returns 409 with `idempotency_conflict`. Do not add an archive path, verified-image claim, profile merge, consent assertion, or analysis job.

- [ ] **Step 4: Verify registry and earlier storage behavior.** Run the Step 2 command and the Task 1 test command, then the package's typecheck/lint commands. Expected: all pass, including replay after database reopen.

- [ ] **Step 5: Commit this slice.** Stage only the Task 2 files; commit as `feat: register studio photographers and submissions`.

## Task 3: Authenticated operator HTTP API

**Files:** Create `src/http/auth.ts`, `body.ts`, `app.ts`, and `src/http/__tests__/api.test.ts`.

**Interfaces:**

- `requireStudioOperator(request: IncomingMessage, secret: string): void` in `auth.ts`; require `Authorization: Bearer <secret>`, use fixed-length digests with constant-time comparison, and never authenticate from cookies or query parameters.
- `readStudioJson(request: IncomingMessage, signal: AbortSignal): Promise<unknown>` in `body.ts`; enforce the 16,384-byte/5,000-ms limits from the plan and narrow parsed JSON in route validation.
- `createStudioApplication(deps: { config: StudioConfig; registry: StudioRegistry }): StudioApplication` in `app.ts`; `StudioApplication` exposes `listen(): Promise<URL>` and `close(): Promise<void>`. Application close owns HTTP resources only; the service owner in Task 4 closes storage afterward.

| Route | Behavior |
| --- | --- |
| `GET /healthz` | 200 liveness response, no authentication and no workspace/secret metadata |
| `GET /readyz` | 200 only after the initialized application is listening |
| `POST /api/v1/photographers` | Authenticated `{ name }`; 201 `{ photographer }` |
| `POST /api/v1/projects` | Authenticated `{ name }`; 201 `{ project }` |
| `POST /api/v1/submissions` | Authenticated `CreateSubmissionInput` and UUID `Idempotency-Key`; 201 `{ submission, replayed }` on initial/replayed creation |
| `GET /api/v1/submissions?after=0&limit=100` | Authenticated bounded cursor page |
| `GET /api/v1/submissions/:id` | Authenticated `{ submission }` or 404 `submission_not_found` |

- [ ] **Step 1: Write failing HTTP behavior tests.** Add a local `httpFixture()` in `api.test.ts` that creates a workspace fixture, a registry, and the application and closes HTTP before storage. Assert:

```ts
expect((await call('/api/v1/submissions')).status).toBe(401);
expect((await call('/healthz')).status).toBe(200);
expect((await createSubmissionWithOperator(validInput, key)).status).toBe(201);
expect((await createSubmissionWithOperator(changedInput, key)).status).toBe(409);
expect((await sendRawJson('x'.repeat(16_385))).status).toBe(413);
expect((await sendAuthorizedJson({ ...validInput, studioId: otherStudioId })).status).toBe(400);
```

`call`, `createSubmissionWithOperator`, `sendRawJson`, and `sendAuthorizedJson` are local HTTP helpers in this test file, using actual loopback requests and only test credentials. `sendRawJson` supplies the valid operator token and JSON content type; cover both declared Content-Length and chunked overflow. Test wrong/missing tokens, cookie-only/query-only credentials, invalid JSON/content type, unknown fields on all POST bodies, invalid cursor/limit/key, unknown resource, and no archive-upload or catalog-ingest route. After every rejected mutation, query the registry and assert no new submission. Open a partial request body, call close, and verify shutdown completes within its 5,000-ms drain deadline with no late write or unhandled rejection. A label containing path separators creates no corresponding file.

- [ ] **Step 2: Establish the red result.** Run `npm --prefix studio-media-server test -- src/http/__tests__/api.test.ts`; expect the missing application/auth/body modules.

- [ ] **Step 3: Implement the bounded authenticated routes.** Authenticate metadata requests before reading bodies; require JSON on POST and reject unknown fields before registry calls. The server selects the studio from configuration, never request input. Return `{ error: code }` for domain errors; unexpected errors return 500 `internal_error` without stack, secret, or SQL details. Return no permissive CORS headers and accept no ambient cookie authentication. Set bounded headers/request timeouts and drain/destroy unfinished requests during close. Check closing state before a mutation and reject new work. Health responses must not disclose workspace identity or the administrator secret.

- [ ] **Step 4: Verify the HTTP slice.** Run the Step 2 command, then the package typecheck/lint commands. Expected: all pass with real network requests, zero writes for rejected requests, and bounded close.

- [ ] **Step 5: Commit this slice.** Stage only the Task 3 files; commit as `feat: expose authenticated studio submission registry`.

## Task 4: Executable service, restart, and process ownership

**Files:** Create `src/service.ts`, `src/main.ts`, `scripts/build.mjs`, and `src/__tests__/service.test.ts`; update `package.json` to make the build script functional and add `start` (`node dist/main.mjs`).

**Interfaces:**

- `startStudioService(config: StudioConfig): Promise<StudioService>` in `service.ts` opens storage, constructs the registry/application, and returns `StudioService { address: URL; close(): Promise<void> }`.
- `StudioService.close()` is idempotent and closes HTTP before SQLite/ownership. Failed startup closes every resource it opened.
- `main.ts` parses configuration, handles SIGINT/SIGTERM, emits one `studio_media_ready` JSON line with the bound loopback URL, and reports only a fixed startup failure code on error. Never emit environment variables, the token, or submitted names.

- [ ] **Step 1: Write failing service and process tests.** Follow the process-isolation pattern in `catalog-server/src/storage/__tests__/database.test.ts` and `catalog-server/src/http/__tests__/builtStartup.test.ts`, without importing their application. Assert:

```ts
expect(restartedRecord.id).toBe(originalRecord.id);
expect(restartedRecord.state).toBe('awaiting_upload');
expect(replayedRecord.id).toBe(originalRecord.id);
expect(secondOwnerExitCode).not.toBe(0);
expect(reopenedAfterKilledOwner.studioId).toBe(originalStudioId);
expect(capturedOutput).not.toContain(testAdminSecret);
```

Build into an isolated test output directory for process tests until the real build is implemented. Use port 0 and readiness output rather than a fixed port or sleep. Register a submission through real HTTP, stop via SIGTERM, restart, and replay the same idempotency key. Kill a separate owner process and verify the next process opens the same committed workspace. Attempt startup with another studio ID and verify failure leaves the original record intact. Assert a failed bind releases the database lock.

- [ ] **Step 2: Establish the red result.** Run `npm --prefix studio-media-server test -- src/__tests__/service.test.ts`; expect missing service/entry-point exports or missing executable build.

- [ ] **Step 3: Implement service composition and executable build.** Build `src/main.ts` to `dist/main.mjs` using esbuild targeting Node 24 with external packages. Use the owned-storage cleanup order above on successful close and every failure path; handle asynchronous shutdown failures with a nonzero exit code. Do not introduce a worker process or model runtime.

- [ ] **Step 4: Verify the complete package.** Run `npm --prefix studio-media-server test`, `npm --prefix studio-media-server run typecheck`, `npm --prefix studio-media-server run lint`, and `npm --prefix studio-media-server run build`. Expected: all pass, process tests release all child processes/ports, and built startup/shutdown preserve committed records.

- [ ] **Step 5: Commit this slice.** Stage only Task 4 files; commit as `feat: run durable studio media registry service`.

## Task 5: Operator documentation and milestone acceptance

**Files:** Create `studio-media-server/.env.example`, `studio-media-server/README.md`, and `docs/manual-testing/2026-10-30-studio-media-foundation.md`.

**Interfaces:** Consume the environment configuration, loopback routes, and scripts above. Produce operator instructions and an evidence record, not additional runtime features.

- [ ] **Step 1: Document a reproducible synthetic workflow.** Describe generating a new studio UUID and independent secret, choosing an empty dedicated data directory, running package checks/build/start, and creating a photographer/project/submission. Use placeholder environment values only; no runnable default administrator credential. Explain that the configured data file binds the studio identity and must never be reused for another studio or pointed at the catalog's volume.

- [ ] **Step 2: State the milestone boundary accurately.** Registration accepts only metadata and enforces only declared size. ZIP transfer, archive checks, baselines, profile assignments, consent validation, user roles, browser UI, analysis, artwork, and backup/restore operation remain later milestones. A submission must never be displayed or described as uploaded, validated, authorized, or analyzed merely because it is registered. Keep live studio use pending the roadmap's operating acceptance.

- [ ] **Step 3: Run the operator workflow with synthetic metadata.** Verify one submission, idempotent retry, conflicting replay, wrong token, >1 GB declaration rejection, graceful stop/restart, and other-studio configuration rejection. Record exact commands/outcomes without the secret. Mark browser/Chrome, live photographer uploads, actual 1 GB transfer, model, and deployment checks **pending — outside this milestone**.

- [ ] **Step 4: Run final checks and review scope.** Run the four package checks from Task 4 and root `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build` because `vite.config.ts` test discovery changed. Run `git diff --check`. Expected: all pass and the root test run does not discover studio-package tests. Inspect the final diff: only the sibling package, `.gitignore`, the one test-exclusion addition, and milestone documentation; no catalog data, extension behavior, model assets, or unrelated changes.

- [ ] **Step 5: Commit the evidence and documentation.** Stage only the Task 5 files; commit as `docs: document studio registry pilot and acceptance`.

## Completion and handoff

Milestone 1 is complete only when an authenticated operator can register and retrieve a submission, the record and retry identity survive process restart, workspace ownership/identity checks pass, and the actual evidence above is recorded. Do not call the broader studio media product complete at that point.

Next, write the separate resumable-intake plan against these registered submission references and the real implementation interfaces. Preserve all later proposal requirements; none is silently dropped merely because it is outside this first slice.
