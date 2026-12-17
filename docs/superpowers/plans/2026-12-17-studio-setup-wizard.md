# Studio Setup Wizard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Batches and Status pages in the studio review app take a ZIP from upload through import, authorization and analysis to review, from a browser on the LAN (US-100).

**Architecture:** The server gains an allowed-hosts setting for its Host/Origin check, read-only list and batch-summary endpoints, and a guard against continuing an analysis job twice. The existing review React app gains a hash-routed shell (Batches, Review, Status), a small tus-core upload client, and a batch page that drives the existing API step by step. Nothing in the review workspace changes behaviour.

**Tech Stack:** Node 24 (`node:sqlite`, `node:http`), TypeScript, React 18 + Vite, Vitest (node and jsdom), Playwright, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-17-studio-setup-wizard-design.md` (approved 2026-12-17). Read it with this plan.

**One deviation from the spec, called out for the owner:** §2 of the spec lists `GET /api/v1/submissions/:id/analysis` (a submission's analysis jobs). This plan replaces it with `GET /api/v1/batches/:submissionId` (one batch summary). That summary already carries the batch's latest analysis job, which is all the batch page needs to find its job again after a reload.

## Global Constraints

- Node `>=24.18.0 <25`. **No new dependencies:** `studio-media-server/package.json` and `package-lock.json` do not change.
- The operator secret lives only in React memory. Never in cookies, `localStorage`, `sessionStorage`, URLs or logs.
- 1 GB means **1,000,000,000 bytes**; the UI states the limit in those words. Upload `PATCH` bodies are at most **4,194,304 bytes**. Headers: `Tus-Resumable: 1.0.0`, and on `PATCH` `Content-Type: application/offset+octet-stream` plus one decimal `Upload-Offset`.
- Every mutation sends a UUID `Idempotency-Key`. The key is created once per step and reused for every retry of that step.
- `STUDIO_MEDIA_ALLOWED_HOSTS`: comma-separated host names or IP literals, no ports, no wildcards, case-insensitive, at most 16. Empty or unset means today's loopback-only behaviour.
- Compose publishes on `${STUDIO_MEDIA_HOST_ADDR:-127.0.0.1}`. Localhost stays the default.
- Copy fixed by the spec, used verbatim:
  - "Face crops (for grouping by model)" (`crop_review`)
  - "People masked out (for grouping by location)" (`exclusion_review`)
  - "Permission record", with the hint "where the models' permission for these photos is recorded, for example 'Release forms, binder 3'"
  - "This ZIP includes a manifest.csv"
  - "Continuing automatically · run N"
  - "The import sandbox can't start on this host" (for `worker_isolation_unavailable`)
- Grants use `materialKind: 'authorized_pilot'`, `expiresAt: null` and `entryIds: null`. Analysis uses `mode: 'automatic'` and `entryIds: null`.
- Test file patterns: server `studio-media-server/src/**/__tests__/*.test.ts`; UI `studio-media-server/ui/src/__tests__/*.test.tsx` (jsdom; **must** end in `.tsx`); browser `studio-media-server/test/browser/*.spec.ts`.
- Code style follows the neighbouring files; `npm run lint` covers `src` and `ui/src`.

## Test environment (read before Task 1)

The laptop has no studio `node_modules` and no Node 24, so tests run on bananas inside the `studio-media:local` image. That image carries Node 24 and the full `node_modules`, dev dependencies included. Two helper scripts live in the session scratchpad. If the scratchpad has been cleared, recreate them from these descriptions.

- `$RUN` = `/private/tmp/claude-501/s/907821885737/scratchpad/run_studio_tests.sh`. Usage: `$RUN "$REPO" <npm-script> [args…]`. It tars `studio-media-server/`, leaving out `node_modules`, `dist`, `.env` and `test-results`, to a fresh `/tmp/studio-tests.*` folder on bananas. It runs
  `docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/w/.tmp -e TMPDIR=/w/.tmp -v <dir>:/w -w /w --entrypoint /bin/sh studio-media:local -c 'mkdir -p /w/.tmp /w/node_modules && for p in /app/node_modules/* /app/node_modules/.bin; do ln -s "$p" /w/node_modules/; done && export PATH=/opt/node/bin:$PATH && npm run --silent <script> -- <args>'`
  and then deletes the folder.
- `$COMPOSE_CHECK` = `/private/tmp/claude-501/s/907821885737/scratchpad/run_compose_check.sh "$REPO"`. It runs `scripts/check-compose-config.mjs` on bananas with the host's Docker CLI, against this checkout's compose files.
- `REPO` is the repository root, `/Users/jasoncot/workspace/github.com/jasoncot/google-chrome-plugin-chat-bridge`.

Baseline on 2026-12-17, branch `feat/us-100-studio-setup-wizard`:
- `$RUN "$REPO" test`: 59 files, 398 tests, all pass.
- `test:ui`: 6 files, 21 tests, all pass.
- `typecheck`, `typecheck:ui`, `typecheck:browser` and `lint` are clean.

Read `$RUN` output with `| sed 's/\x1b\[[0-9;]*m//g' | grep -E "Test Files|Tests |FAIL|Error"`.

## Review Focus

1. **A resumed upload given a different file:** after a reload the page only knows `declaredBytes`. A file of another size must be refused before any byte is sent, with a message naming both sizes. Test in Task 8.
2. **Another batch already uploading** (`409 studio_upload_active`): the step must name that batch and link to it, not show a raw error. Test in Task 8.
3. **Two open tabs both auto-continuing:** the second `continue` gets `409 analysis_already_continued`. The page must treat that as "already continued", reload the batch and follow the new job, with no error shown. Tests in Tasks 4 and 9.
4. **Session lost mid-upload** (`401` or `403` on `PATCH`): the upload stops at once, the app logs out, and nothing retries with an old credential. Test in Task 7.
5. **Allowed-host spelling:** `Bananas.TrailOff.net.` in `.env` must match a browser's `bananas.trailoff.net:8792`, while a listed host on the wrong port is refused. Tests in Task 1.

---

### Task 1: LAN access by named hosts

**Files:**
- Modify: `studio-media-server/src/config.ts` (add `allowedHosts`)
- Modify: `studio-media-server/src/service.ts:16-26` (pass `STUDIO_MEDIA_ALLOWED_HOSTS` through)
- Modify: `studio-media-server/src/http/originGuard.ts` (rename and extend)
- Modify: `studio-media-server/src/http/app.ts:12,43` (call the renamed guard with `config.allowedHosts`)
- Modify: `studio-media-server/docker/systemd-entrypoint.sh` (add `STUDIO_MEDIA_ALLOWED_HOSTS` to the copied `keys`)
- Modify: `studio-media-server/compose.yml` (ports line)
- Modify: `studio-media-server/scripts/check-compose-config.mjs`
- Modify: `studio-media-server/.env.example`, `studio-media-server/README.md`
- Test: `studio-media-server/src/__tests__/config.test.ts`, `studio-media-server/src/http/__tests__/originGuard.test.ts`

**Interfaces:**
- Produces:
  - `StudioConfig.allowedHosts: string[]`, normalized: lowercase, no surrounding `[]`, no trailing `.`.
  - `requireAllowedOrigin(request: IncomingMessage, boundOrigin: URL, mutation: boolean, allowedHosts: readonly string[]): void`. It replaces `requireLoopbackOrigin`, and every caller is updated.

- [ ] **Step 1: Write failing config tests** in `config.test.ts`, extending the file's existing env fixture:
  - `parses allowed hosts`: `STUDIO_MEDIA_ALLOWED_HOSTS=' Bananas.TrailOff.net. ,192.168.0.20,[fe80::1] '` → `allowedHosts` equals `['bananas.trailoff.net','192.168.0.20','fe80::1']`.
  - `defaults allowed hosts to none`: unset or `''` → `[]`.
  - `rejects invalid allowed hosts`: each of `'bananas:8792'`, `'*.trailoff.net'`, `'a,,b'`, `'http://bananas'`, `'bad_host'` and a list of 17 valid names throws `Error('invalid_allowed_hosts')`.
- [ ] **Step 2: Write failing guard tests** in `originGuard.test.ts`. Rename the import to `requireAllowedOrigin` and pass `[]` in every existing call. Add `accepts listed LAN hosts and refuses everything else`, bound to `new URL('http://0.0.0.0:8792')` with allowed `['bananas.trailoff.net','192.168.0.20']`:
  - accepted: `request('bananas.trailoff.net:8792','http://bananas.trailoff.net:8792')` with mutation `true`; `request('BANANAS.trailoff.net.:8792')`; `request('192.168.0.20:8792','http://192.168.0.20:8792')`.
  - refused with `{ status: 403, code: 'invalid_origin' }`: `request('other.trailoff.net:8792')`; `request('bananas.trailoff.net:9999')`; `request('bananas.trailoff.net:8792','http://evil.example:8792')`, mutation `true`; `request('bananas.trailoff.net:8792','http://192.168.0.20:8792')` (Origin host differs from Host); duplicate Host headers.
- [ ] **Step 3: Run and see them fail.** `$RUN "$REPO" test src/__tests__/config.test.ts src/http/__tests__/originGuard.test.ts`. Expected: FAIL, because `allowedHosts` is undefined and `requireAllowedOrigin` is not exported.
- [ ] **Step 4: Implement.**
  - In `config.ts`, parse `STUDIO_MEDIA_ALLOWED_HOSTS`: split on `,` and trim each entry. Throw `invalid_allowed_hosts` for an empty entry in a non-empty list, or for more than 16 entries. Normalize each entry: lowercase, strip `[]`, strip one trailing `.`. Accept it when `isIP()` is non-zero, or when it matches `/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/`.
  - In `service.ts`, add `STUDIO_MEDIA_ALLOWED_HOSTS: input.allowedHosts.join(',')`.
  - In `originGuard.ts`, change `loopback(hostname)` to `allowed(hostname, allowedHosts)`: loopback **or** the normalized name is in `allowedHosts`. Keep every other rule exactly.
  - In `app.ts`, pass `config.allowedHosts`.
- [ ] **Step 5: Run and see them pass.** Run the same command. Expected: PASS. Then run `$RUN "$REPO" test` and expect all files to pass (59 or more).
- [ ] **Step 6: Compose and entrypoint.**
  - `compose.yml` ports become `- "${STUDIO_MEDIA_HOST_ADDR:-127.0.0.1}:${STUDIO_MEDIA_HOST_PORT:-8792}:8792"`.
  - In `check-compose-config.mjs`, the required entry becomes that string. The port-block rule becomes "every published line starts with `${STUDIO_MEDIA_HOST_ADDR:-127.0.0.1}:`". Run `docker compose config` with `STUDIO_MEDIA_HOST_ADDR` deleted from the child environment, and expect `host_ip: 127.0.0.1`. Run it again with `STUDIO_MEDIA_HOST_ADDR=192.0.2.10`, and expect `host_ip: 192.0.2.10`. The `compose.apparmor.yml` layered run must keep passing.
  - Add `STUDIO_MEDIA_ALLOWED_HOSTS` to the `keys` array in `docker/systemd-entrypoint.sh`. Without it the setting never reaches the service in a container.
- [ ] **Step 7: Run the compose check.** `$COMPOSE_CHECK`. Expected: `{"result":"pass",…}`.
- [ ] **Step 8: Docs.**
  - `.env.example`: commented `STUDIO_MEDIA_ALLOWED_HOSTS=` and `STUDIO_MEDIA_HOST_ADDR=` lines, with a one-line explanation each.
  - README: a "Reaching the studio from your LAN" section in the Docker part. It covers both settings, gives an example (`STUDIO_MEDIA_HOST_ADDR=0.0.0.0`, `STUDIO_MEDIA_ALLOWED_HOSTS=bananas.trailoff.net`), and states that the operator secret crosses the network unencrypted over plain HTTP, so use this only on a trusted network. It ends with two `curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: …'` checks: a listed host returns 200 from `/healthz`, an unlisted one returns 403.
  - Update the "only supported bind hosts" sentence in the README to mention allowed hosts.
- [ ] **Step 9: Commit.** `git add` the files above, then `git commit -m "feat(US-100): allow named LAN hosts through the studio host check"`.

### Task 2: List photographers and projects

**Files:**
- Modify: `studio-media-server/src/submissions/submissionTypes.ts` (add `listPhotographers` and `listProjects` to `StudioRegistry`)
- Modify: `studio-media-server/src/submissions/registry.ts`
- Modify: `studio-media-server/src/http/app.ts` (`GET` routes, next to the submissions list)
- Create: `studio-media-server/shared/batchDtos.ts` (the `NamedRecord` part only; Task 3 adds the rest)
- Modify: `studio-media-server/README.md` (API table)
- Test: `studio-media-server/src/http/__tests__/api.test.ts`

**Interfaces:**
- Produces:
  - `export interface NamedRecord { id: string; name: string; createdAt: number }`
  - `export interface NamedRecordPage { items: NamedRecord[]; nextAfter: number | null }` in `shared/batchDtos.ts`
  - `StudioRegistry.listPhotographers(after: number, limit: number): NamedRecordPage`, and the same for `listProjects`.
  - `GET /api/v1/photographers?after=0&limit=100` and `GET /api/v1/projects?…` return `NamedRecordPage`.
- Note: `photographers` and `projects` have no `seq` column. Use SQLite's `rowid` as the cursor, in ascending creation order, with `nextAfter` set to the last `rowid` when the page is full. Do not add a migration.

- [ ] **Step 1: Write failing tests** in `api.test.ts`:
  - `lists photographers and projects in creation order with a cursor`: create 3 photographers via `POST`. Then `GET /api/v1/photographers?limit=2` returns 2 items in creation order and a numeric `nextAfter`; the next page returns the third item and `nextAfter: null`. Do the same for projects. The fixture already creates one of each; count it.
  - `requires the operator for lists`: an unauthorized `GET` returns 401. `limit=0` and `limit=101` return 400 `invalid_page`.
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test src/http/__tests__/api.test.ts`. Expected: FAIL with 404 `not_found`.
- [ ] **Step 3: Implement** the registry methods and routes. Validate pages with `operatorPage(url)` from `src/http/operatorRoutes.ts`.
- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: README.** Add both routes to the API table.
- [ ] **Step 6: Commit.** `git commit -m "feat(US-100): list photographers and projects"`.

### Task 3: Batch summaries

**Files:**
- Modify: `studio-media-server/shared/batchDtos.ts`
- Create: `studio-media-server/src/batches/batchSummaries.ts`
- Create: `studio-media-server/src/http/batchRoutes.ts`
- Modify: `studio-media-server/src/service.ts` (add the batch routes to `operatorRoutes`)
- Modify: `studio-media-server/src/http/__tests__/api.test.ts` `httpFixture` (same wiring)
- Modify: `studio-media-server/README.md`
- Test: `studio-media-server/src/http/__tests__/batches.test.ts`

**Interfaces:**
- Consumes: `NamedRecord` (Task 2).
- Produces, in `shared/batchDtos.ts`:
  ```ts
  export type BatchUploadState = 'allocating'|'uploading'|'verifying'|'bytes_verified'|'rejected'|'failed'|'deleting'|'cancelled'|'expired'|'retired';
  export type BatchImportState = 'queued'|'hashing'|'inventory'|'waiting_capacity'|'streaming'|'validating'|'publishing'|'interrupted'|'cancel_requested'|'completed'|'completed_with_issues'|'rejected'|'cancelled'|'withdrawn';
  export interface BatchSummary {
    submissionId: string; seq: number; name: string; createdAt: number; declaredBytes: number;
    photographer: { id: string; name: string }; project: { id: string; name: string };
    upload: { uploadPath: string; state: BatchUploadState; committedBytes: number; failureCode: string | null; actualSha256: string | null } | null;
    import: { id: string; state: BatchImportState; reasonCode: string | null; importedImages: number; rejected: number; ignored: number; reportRevision: number; acknowledgementPending: boolean } | null;
    purposes: Purpose[];                       // active pilot purposes for this submission, sorted
    analysis: { jobId: string; state: AnalysisState; reasonCode: string | null; counts: AnalysisCounts; parentContinuationId: string | null } | null; // newest analysis-kind job
    withdrawn: boolean;
  }
  export interface BatchPage { items: BatchSummary[]; nextAfter: number | null }
  ```
  `Purpose`, `AnalysisState` and `AnalysisCounts` are imported from `./analysisDtos`.
- Produces, in `batchSummaries.ts`: `createBatchSummaries(db: StudioDatabase): { list(after: number, limit: number): BatchPage; get(submissionId: string): BatchSummary | null }`.
- Produces, in `batchRoutes.ts`: `createBatchRoutes(summaries): OperatorRoutes`, serving:
  - `GET /api/v1/batches?after=0&limit=50`: newest first by `submissions.seq`. `after=0` means start from the newest; otherwise `seq < after`. `limit` is 1–100, default 50, and `nextAfter` is the last `seq` when the page is full.
  - `GET /api/v1/batches/:submissionId`: `{ batch }`, or 404 `submission_not_found`. A non-UUID id returns 400 `invalid_submission_id`.
- Rules:
  - `acknowledgementPending` is `state === 'completed_with_issues' && acknowledged_at IS NULL`.
  - `uploadPath` is `/api/v1/uploads/<uploadId>`, the same value `GET …/upload` returns.
  - When a withdrawal row exists, `withdrawn` is `true` and `import`, `purposes` and `analysis` report only states and counts. Never include import settings, file names or claims.

- [ ] **Step 1: Write failing tests** in `batches.test.ts`. Build the fixture like `api.test.ts`'s `httpFixture` and insert rows straight into `studio_uploads`, `import_jobs`, `pilot_grants`, `pilot_purposes`, `analysis_jobs` and `media_withdrawals`. Column lists are in `src/storage/migrations.ts`.
  - `summarizes a batch at each stage`: a submission with no upload has `upload: null, import: null, purposes: [], analysis: null, withdrawn: false`. With an upload in `uploading`, `committedBytes` is 40. With a `completed_with_issues` import whose `acknowledged_at` is null, `acknowledgementPending` is `true` and the counts come from `counts_json`. With two `analysis_jobs` rows, the newer one (higher `rowid`) is reported.
  - `pages newest first`: 3 submissions with `limit=2` → seqs `[3,2]`, `nextAfter: 2`, then `[1]` and `null`.
  - `gets one batch and refuses unknown ids`: `GET /api/v1/batches/<id>` → `{ batch }`. An unknown UUID → 404 `submission_not_found`. `'abc'` → 400 `invalid_submission_id`.
  - `reveals nothing extra after withdrawal`: with a `media_withdrawals` row, the JSON contains no `settings` key and no entry file names, and `withdrawn: true`.
  - `requires the operator`: no Bearer → 401.
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test src/http/__tests__/batches.test.ts`. Expected: FAIL with 404 `not_found`.
- [ ] **Step 3: Implement** `createBatchSummaries`: one page query joining `submissions`, `photographers` and `projects`, then per-submission reads with prepared statements. Then implement `createBatchRoutes`, and wire it in `service.ts` and in `api.test.ts`'s fixture.
- [ ] **Step 4: Run and see them pass,** then run the full suite. `$RUN "$REPO" test`. Expected: all pass.
- [ ] **Step 5: README.** Add both routes to the API table.
- [ ] **Step 6: Commit.** `git commit -m "feat(US-100): batch summaries for the wizard"`.

### Task 4: Refuse a second continuation of the same analysis job

**Files:**
- Modify: `studio-media-server/src/analysis/analysisCoordinator.ts:145-161` (`continue`)
- Test: `studio-media-server/src/analysis/__tests__/analysisRecovery.test.ts`

**Interfaces:**
- Produces: `POST /api/v1/analysis/jobs/:id/continue` returns `409 analysis_already_continued` when a job with `parent_continuation_id = :id` exists and the key is not that continuation's key. A replay with the original key returns the same child, as today.

- [ ] **Step 1: Write the failing test** `refuses a second continuation but replays the first`, built as `continuationKeepsReviewsAndRetryAllowance` sets up its interrupted parent:
  ```ts
  const key = randomUUID();
  const child = await f.coordinator.continue(parent.id, key);
  await expect(f.coordinator.continue(parent.id, randomUUID())).rejects.toMatchObject({ status: 409, code: 'analysis_already_continued' });
  expect((await f.coordinator.continue(parent.id, key)).id).toBe(child.id);
  expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_jobs WHERE parent_continuation_id=?').get(parent.id)?.n).toBe(1);
  ```
- [ ] **Step 2: Run and see it fail.** `$RUN "$REPO" test src/analysis/__tests__/analysisRecovery.test.ts`. Expected: FAIL, because the second call creates another child.
- [ ] **Step 3: Implement.** Inside the transaction, after the `readAction` replay check and before the `interrupted` check, throw `new StudioError(409, 'analysis_already_continued')` when `SELECT 1 FROM analysis_jobs WHERE parent_continuation_id=?` finds a row.
- [ ] **Step 4: Run and see it pass,** then run the full suite. Expected: all pass.
- [ ] **Step 5: README.** In the analysis section, one sentence: a job can be continued once; repeat calls with a new key return 409 `analysis_already_continued`.
- [ ] **Step 6: Commit.** `git commit -m "fix(US-100): an analysis job can be continued only once"`.

### Task 5: App shell, routes and the studio API client

**Files:**
- Create: `studio-media-server/ui/src/request.ts` (move `request` and `ReviewApiError` out of `api.ts`)
- Modify: `studio-media-server/ui/src/api.ts` (use `request.ts`; re-export `ReviewApiError` so existing imports keep working)
- Create: `studio-media-server/ui/src/studioApi.ts`, `studio-media-server/ui/src/route.ts`, `studio-media-server/ui/src/Shell.tsx`
- Modify: `studio-media-server/ui/src/App.tsx` (optional props), `studio-media-server/ui/src/CollectionList.tsx` (optional prop), `studio-media-server/ui/src/main.tsx` (render `Shell`), `studio-media-server/ui/src/review.css`
- Modify: `studio-media-server/test/browser/review.spec.ts` (`login` opens `/review/#/review`)
- Test: `studio-media-server/ui/src/__tests__/route.test.tsx`, `studio-media-server/ui/src/__tests__/Shell.test.tsx`

**Interfaces:**
- Produces, in `request.ts`:
  - `export class ReviewApiError extends Error { status: number; code: string }`, unchanged.
  - `export function createRequest(getCredential: () => string | null): <T>(path: string, signal?: AbortSignal, method?: string, body?: unknown, key?: string) => Promise<T>`. Behaviour is identical to today's inner `request`.
- Produces, in `route.ts`:
  - `type Route = { page: 'batches' } | { page: 'batch'; submissionId: string | null } | { page: 'review'; submissionId: string | null } | { page: 'status' }`. A `batch` route with a `null` id is a new batch.
  - `parseRoute(hash: string): Route`. `''`, `'#'`, `'#/'` and unknown paths give `{page:'batches'}`. `#/batches/new` gives `{page:'batch',submissionId:null}`. `#/batches/<uuid>` gives that id. `#/review?submission=<uuid>` gives that id. Any non-UUID id becomes `null`.
  - `routeHash(route: Route): string`, the inverse.
- Produces, in `studioApi.ts`: `createStudioApi(getCredential): StudioApi`, built on `createRequest`. Every mutation takes an explicit `key: string` argument, so callers can reuse it.
  ```ts
  interface StudioApi {
    photographers(after?: number, signal?: AbortSignal): Promise<NamedRecordPage>;
    projects(after?: number, signal?: AbortSignal): Promise<NamedRecordPage>;
    createPhotographer(name: string, key: string): Promise<NamedRecord>;
    createProject(name: string, key: string): Promise<NamedRecord>;
    createSubmission(input: { projectId: string; photographerId: string; name: string; declaredBytes: number }, key: string): Promise<{ submission: { id: string } }>;
    allocateUpload(submissionId: string, key: string): Promise<{ upload: { uploadPath: string; committedBytes: number; state: BatchUploadState } }>;
    cancelUpload(submissionId: string): Promise<void>;                      // DELETE …/upload, 204
    batches(after?: number, signal?: AbortSignal): Promise<BatchPage>;
    batch(submissionId: string, signal?: AbortSignal): Promise<BatchSummary>;
    startImport(submissionId: string, manifest: boolean, key: string): Promise<unknown>; // settings {manifestPath: manifest?'manifest.csv':null, defaults:{profileRef:null,permissionRef:null}, folders:[]}
    importEntries(importId: string, after?: number, signal?: AbortSignal): Promise<{ items: ImportEntryItem[]; nextAfter: number | null }>;
    acknowledgeImport(importId: string, expectedReportRevision: number, key: string): Promise<unknown>;
    grant(submissionId: string, purposes: Purpose[], evidenceRef: string, key: string): Promise<GrantReceipt>;
    startAnalysis(submissionId: string, purposes: Purpose[], key: string): Promise<AnalysisJob>;
    job(jobId: string, signal?: AbortSignal): Promise<AnalysisJob>;
    continueJob(jobId: string, key: string): Promise<AnalysisJob>;
    retryJob(jobId: string, key: string): Promise<AnalysisJob>;
    cancelJob(jobId: string, key: string): Promise<AnalysisJob>;
    status(signal?: AbortSignal): Promise<StudioStatus>; // GET /healthz, /api/v1/intake/capacity, /api/v1/import-capacity, /api/v1/analysis/capacity in parallel
  }
  // ImportEntryItem is the UI-side subset of the server's EntryReport (src/review/reviewTypes.ts):
  interface ImportEntryItem { id: string; ordinal: number; displayPath: string | null; kind: string; outcome: string; reasonCode: string | null }
  type AnalysisStage = 'prepare' | 'face' | 'person' | 'segment' | 'render';
  interface StudioStatus {
    healthy: boolean;                                   // /healthz returned 200
    intake: { limitBytes: number; availableBytes: number } | null;
    imports: { available: boolean; reasonCode: string | null } | null;
    analysis: Record<AnalysisStage, { available: boolean; reasonCode: string | null }> | null;
  }                                                     // null part = that request failed
  ```
  `cancelUpload` must handle a 204 with no body; `createRequest` parses JSON, so give it a `void` path or a separate call.
- Produces, in `App.tsx`: `App(props: { chrome?: boolean; initialSubmissionId?: string })`, with defaults `chrome = true` and `initialSubmissionId = ''`. With `chrome = false`, the existing `<header className="topbar">` is not rendered. `initialSubmissionId` passes through to `CollectionList`'s new `initialSubmissionId` prop, which seeds its `submissionId` state.
- Produces, in `Shell.tsx`, the default export `Shell()`:
  - No credential: render `<App />`, today's login screen, unchanged.
  - Otherwise: a top bar with brand, links (Batches `#/batches`, Review `#/review`, Status `#/status`), a slot for the status badge (Task 6), and Log out. Below it, the page for `parseRoute(location.hash)`, re-read on `hashchange`. Review renders `<App chrome={false} initialSubmissionId={…} />`; the other pages are placeholders until later tasks.

- [ ] **Step 1: Write failing tests.**
  - `route.test.tsx`:
    - `parses every page`: covers each mapping above, including `'#/batches/not-a-uuid'` → `{page:'batch',submissionId:null}`.
    - `round-trips hashes`: `parseRoute(routeHash(r))` equals `r` for each kind.
  - `Shell.test.tsx`:
    - `shows the login screen first`: the label "Operator credential" is present.
    - `lands on Batches after login`: after logging in, the Batches link has `aria-current="page"`, and no "Start analysis" button is present.
    - `opens review prefilled from the hash`: with `location.hash = '#/review?submission=<uuid>'`, after login the "Submission ID" input has that value, and the review header is not duplicated (exactly one "Log out" button).
    - `logs out`: clicking Log out shows the login screen.
  - Use `fetch` stubs like `App.test.tsx`.
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test:ui ui/src/__tests__/route.test.tsx ui/src/__tests__/Shell.test.tsx`. Expected: FAIL, because the modules are missing.
- [ ] **Step 3: Implement** `request.ts`, `route.ts`, `studioApi.ts`, `Shell.tsx`, the `App`/`CollectionList` props and `main.tsx`. Add minimal top-bar nav styles in `review.css`.
- [ ] **Step 4: Run all UI tests.** `$RUN "$REPO" test:ui`. Expected: PASS, with the existing 21 tests unchanged.
- [ ] **Step 5: Browser test helper.** In `review.spec.ts`, `login` navigates to `new URL('/review/#/review', fixture.address())`. Run `$RUN "$REPO" typecheck:browser` and expect it clean.
- [ ] **Step 6: Typecheck and lint.** `$RUN "$REPO" typecheck:ui` and `$RUN "$REPO" lint`. Expected: clean.
- [ ] **Step 7: Commit.** `git commit -m "feat(US-100): studio app shell with Batches, Review and Status pages"`.

### Task 6: Plain-language messages and the Status page

**Files:**
- Create: `studio-media-server/ui/src/messages.ts`, `studio-media-server/ui/src/status/StatusPage.tsx`, `studio-media-server/ui/src/status/useStatus.ts`
- Modify: `studio-media-server/ui/src/Shell.tsx` (route `status`, badge)
- Test: `studio-media-server/ui/src/__tests__/messages.test.tsx`, `studio-media-server/ui/src/__tests__/StatusPage.test.tsx`

**Interfaces:**
- Produces, in `messages.ts`:
  - `describeReason(code: string | null): { text: string; action: string | null }`.
  - `describeError(error: unknown): { text: string; action: string | null }`. It accepts a `ReviewApiError`, a network `TypeError`, or anything else.
  - Each table maps an error code to its sentence. Required entries:
    - `worker_isolation_unavailable` → "The import sandbox can't start on this host", with an action naming the README section "Linux hosts that restrict user namespaces".
    - `analysis_isolation_unavailable` → the same pattern for analysis.
    - `studio_upload_active`, `upload_busy`, `submission_not_eligible`, `analysis_queue_full`, `analysis_budget_exhausted`, `analysis_already_continued`, `analysis_nothing_to_continue`, `analysis_version_mismatch`, `idempotency_conflict`, `sha256_mismatch`, `archive_in_use`, `invalid_origin`, `authentication_required`.
  - An unknown code returns "Something went wrong (<code>)" with action "Retry". Codes are shown only as `[a-z_]{1,64}`; anything else becomes `request_failed`.
- Produces, in `useStatus.ts`: `useStatus(api: StudioApi): { status: StudioStatus | null; problem: boolean; refresh(): void }`, built on `api.status()` (Task 5). It polls every 15 s while `document.visibilityState === 'visible'`. `problem` is true when import or any analysis stage is unavailable or health fails.
- `StatusPage` shows:
  - one row for health;
  - one row for upload space (`availableBytes` formatted, with "of <limit>");
  - one row for import;
  - one row each for prepare, face, person, segment and render.
  
  Each row shows ✓ or the `describeReason` text and action. The top-bar badge reads "Status ● ready", or "Status ● needs attention" with an amber class when `problem` is true.

- [ ] **Step 1: Write failing tests.**
  - `messages.test.tsx`: `describes isolation failures with the README pointer`; `falls back for unknown and malformed codes` (`'weird code!'` → mentions `request_failed`).
  - `StatusPage.test.tsx`: `shows each stage`, with capacity stubs where import is unavailable (`worker_isolation_unavailable`) and analysis is available. It expects the sentence "The import sandbox can't start on this host", five analysis rows, and the badge text "needs attention".
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test:ui ui/src/__tests__/messages.test.tsx ui/src/__tests__/StatusPage.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all UI tests, typecheck:ui and lint.** Expected: PASS and clean.
- [ ] **Step 5: Commit.** `git commit -m "feat(US-100): Status page and plain-language messages"`.

### Task 7: Browser upload client (tus core)

**Files:**
- Create: `studio-media-server/ui/src/upload/tusUpload.ts`
- Test: `studio-media-server/ui/src/__tests__/tusUpload.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  export const PIECE_BYTES = 4_194_304;
  export interface UploadProgress { committedBytes: number; totalBytes: number }
  export type UploadEnd = { kind: 'complete' } | { kind: 'paused' } | { kind: 'gone' } | { kind: 'unauthorized' } | { kind: 'failed'; code: string };
  export interface UploadHandle { pause(): void; done: Promise<UploadEnd> }
  export function startUpload(options: {
    file: Blob; uploadPath: string; credential: string;
    onProgress(progress: UploadProgress): void;
    fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;  // test seams
  }): UploadHandle;
  ```
- Behaviour:
  - `HEAD` first to read `Upload-Offset`. Then `PATCH` `file.slice(offset, offset + PIECE_BYTES)` repeatedly, sending the exact headers from Global Constraints plus `Authorization: Bearer`.
  - After each `204`, report progress from the response's `Upload-Offset`. Progress always comes from the server, never from bytes sent.
  - On a network error, a `5xx`, or a `409` (stale offset or `upload_busy`), go back to `HEAD` and retry, with backoff of 1, 2, 4, 8 and 16 s capped at 30 s. After 8 failures in a row, end `{kind:'failed', code}`.
  - `410` ends `{kind:'gone'}`. `401` or `403` ends `{kind:'unauthorized'}` immediately, with no retry. Any other `4xx` ends `{kind:'failed', code}` without retrying.
  - `pause()` lets the in-flight `PATCH` finish, then ends `{kind:'paused'}`.
  - The upload ends `{kind:'complete'}` when the offset equals `file.size`.

- [ ] **Step 1: Write failing tests** against a fake fetch that keeps a server-side offset:
  - `sends 4 MiB pieces with tus headers`: a 9,000,000-byte `Blob` → 3 `PATCH` calls of 4,194,304, 4,194,304 and 611,392 bytes. Every request has `Tus-Resumable: 1.0.0`; each `PATCH` has `Content-Type: application/offset+octet-stream` and the matching `Upload-Offset`. The final progress is `{committedBytes: 9000000, totalBytes: 9000000}`.
  - `resumes from the server offset`: `HEAD` returns `Upload-Offset: 4194304`, so the first `PATCH` starts at 4,194,304.
  - `re-reads the offset after a lost response`: the second `PATCH` commits on the fake server, then rejects with `TypeError`. The next request is a `HEAD`, the following `PATCH` uses the committed offset, and no byte range is sent twice after the `HEAD`.
  - `stops on 401 without retrying`: ends `{kind:'unauthorized'}` and makes exactly 2 calls (HEAD, PATCH).
  - `ends on 410`: ends `{kind:'gone'}`.
  - `pauses after the current piece`: `pause()` during the first `PATCH` → ends `{kind:'paused'}` after exactly 1 `PATCH`.
  - `gives up after 8 consecutive failures`: a fake that always returns 500 → `{kind:'failed', code:'request_failed'}`, using an instant `sleep`.
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test:ui ui/src/__tests__/tusUpload.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** `startUpload`.
- [ ] **Step 4: Run and see them pass,** then run typecheck:ui and lint. Expected: PASS and clean.
- [ ] **Step 5: Commit.** `git commit -m "feat(US-100): resumable browser upload client"`.

### Task 8: Batches page and the batch page's first three steps

**Files:**
- Create: `studio-media-server/ui/src/batches/nextAction.ts`, `studio-media-server/ui/src/batches/BatchesPage.tsx`, `studio-media-server/ui/src/batches/BatchPage.tsx`, `studio-media-server/ui/src/batches/WhoStep.tsx`, `studio-media-server/ui/src/batches/UploadStep.tsx`, `studio-media-server/ui/src/batches/ImportStep.tsx`, `studio-media-server/ui/src/batches/stepKeys.ts`
- Modify: `studio-media-server/ui/src/Shell.tsx` (routes `batches` and `batch`), `studio-media-server/ui/src/review.css`
- Test: `studio-media-server/ui/src/__tests__/nextAction.test.tsx`, `studio-media-server/ui/src/__tests__/BatchesPage.test.tsx`, `studio-media-server/ui/src/__tests__/BatchPage.test.tsx`

**Interfaces:**
- Consumes: `StudioApi` (Task 5), `startUpload` (Task 7), `describeError` and `describeReason` (Task 6), `BatchSummary` (Task 3).
- Produces, in `nextAction.ts`:
  - `type Stage = 'register'|'upload'|'verifying'|'upload_failed'|'import'|'importing'|'import_issues'|'authorize'|'analysing'|'continue'|'retry'|'ready'|'withdrawn'`.
  - `stageOf(batch: BatchSummary): Stage`, and `actionLabel(stage: Stage, batch: BatchSummary): string | null`. The labels follow the spec's stage table exactly: "Upload ZIP", "Resume upload", null (verifying), "Start a new batch with this ZIP", "Import", "View progress", "Review issues", "Authorize & analyse", "View progress", "Continue analysis", "Retry", "Open in review", null (withdrawn).
  - The `upload` stage covers a missing upload, `allocating` and `uploading`. `actionLabel('upload', batch)` is "Upload ZIP" when there is no upload or `committedBytes` is 0, and "Resume upload" otherwise.
  - The `upload_failed` stage covers `rejected`, `failed`, `cancelled` and `expired`. The batch page shows `describeReason(upload.failureCode)`, and the action links to `#/batches/new`.
  - `continue` is the newest analysis job `interrupted` with `analysis_budget_exhausted`. `retry` is any other `interrupted`.
- Produces, in `stepKeys.ts`: `useStepKey(step: string): { key: string; renew(): void }`. It keeps one UUID per step in a `useRef`, and `renew()` is called only after that step succeeds.
- `BatchesPage` lists `api.batches()` with "Load more". Each row shows `<project> · <photographer>`, the batch name, a stage line (for example "Uploading 640 MB of 1 GB (paused)"), and the action as a link to `#/batches/<id>`. A "+ New batch" link goes to `#/batches/new`.
- `BatchPage` takes a `Route` of kind `batch`. With an id it loads `api.batch(id)` and refreshes every 3 s while visible and while the stage is `verifying`, `importing` or `analysing`. Sections for Who/what, Upload, Import, Authorize and Analyse: completed ones collapse to one summary line, the current one is open, and later ones are greyed out. This task implements the first three sections; Authorize and Analyse are rendered greyed until Task 9.
- `WhoStep`:
  - Photographer and project selects loaded from Task 2's lists, each with "+ New" (inline name input, `createPhotographer`/`createProject` with a step key).
  - A file input accepting `.zip`. The batch name defaults to the file name without `.zip`.
  - "Start upload" is disabled until photographer, project, name and file are all set.
  - A file larger than 1,000,000,000 bytes shows "This ZIP is <n> bytes; the limit is 1,000,000,000 bytes (1 GB)." and nothing is registered.
- `UploadStep`:
  - New batch: `createSubmission` (step key) → `allocateUpload` (step key) → `startUpload`. Then the hash becomes `#/batches/<id>` (via `history.replaceState`, so Back doesn't return to a half-made new batch).
  - It shows server-committed progress, Pause, and Cancel. Cancel asks `confirm('Cancel this upload and delete what was sent?')`, then calls `cancelUpload`.
  - Existing batch in the `upload` stage: shows "Choose the same ZIP to continue". A chosen file whose `size !== declaredBytes` is refused with "This file is <a> bytes but the batch expects <b> bytes.". In the same page session, the name and `lastModified` from the original pick are compared too, and a mismatch asks for confirmation.
  - `409 studio_upload_active` from `allocateUpload` names the active batch, found from `api.batches()` as the one with upload state `uploading` or `allocating`, and links to it.
  - `{kind:'unauthorized'}` calls the session's `logout()`.
- `ImportStep`:
  - The checkbox "This ZIP includes a manifest.csv" is unchecked by default, and "Import" calls `startImport` with a step key.
  - While importing it shows the import state. When done it shows imported, rejected and ignored counts. Rejected and ignored entries come from `importEntries`, listed with `describeReason` text.
  - `completed_with_issues` with `acknowledgementPending` shows "Acknowledge", which calls `acknowledgeImport(importId, reportRevision, key)`. Beside it: "Acknowledging starts the 48-hour countdown for deleting the uploaded ZIP; your imported photos stay."

- [ ] **Step 1: Write failing tests.**
  - `nextAction.test.tsx`, `maps every stage to the spec's action`: one `BatchSummary` fixture per row of the spec's table, including both "Upload ZIP" and "Resume upload", `continue` versus `retry`, and `withdrawn`.
  - `BatchesPage.test.tsx`:
    - `lists batches newest first with their action`: two summaries from the stub; rows show project · photographer and the action link `href="#/batches/<id>"`.
    - `loads more`: a second page is appended.
  - `BatchPage.test.tsx`:
    - `refuses a ZIP over the limit before registering`: a `File` stub with `size: 1_000_000_001`, so no `POST /api/v1/submissions` is made, and the limit sentence shows.
    - `registers once despite a double click`: two clicks on "Start upload" make exactly one `POST /api/v1/submissions`, and both use the same `Idempotency-Key`.
    - `refuses a different-size file when resuming`: batch `declaredBytes: 100`, a chosen file of 99 bytes, so no `HEAD`/`PATCH` is sent and the sizes sentence shows.
    - `names the active upload`: `PUT …/upload` → 409 `studio_upload_active`. The message includes the other batch's name, plus a link to it.
    - `imports without a manifest by default`: the `POST …/import` body has `settings.manifestPath === null`.
    - `acknowledges an import with issues`: the `POST /api/v1/imports/<id>/acknowledgements` body is `{expectedReportRevision: 3}`.
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test:ui ui/src/__tests__/nextAction.test.tsx ui/src/__tests__/BatchesPage.test.tsx ui/src/__tests__/BatchPage.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all UI tests, typecheck:ui and lint.** Expected: PASS and clean.
- [ ] **Step 5: Commit.** `git commit -m "feat(US-100): Batches page and batch upload and import steps"`.

### Task 9: Authorize & analyse, with automatic continuation

**Files:**
- Create: `studio-media-server/ui/src/batches/AnalyseStep.tsx`, `studio-media-server/ui/src/batches/autoContinue.ts`
- Modify: `studio-media-server/ui/src/batches/BatchPage.tsx`
- Test: `studio-media-server/ui/src/__tests__/autoContinue.test.tsx`, `studio-media-server/ui/src/__tests__/AnalyseStep.test.tsx`

**Interfaces:**
- Produces, in `autoContinue.ts`:
  ```ts
  export function shouldAutoContinue(job: AnalysisJob, enabled: boolean): boolean;
  // true only when enabled, job.state === 'interrupted', job.reasonCode === 'analysis_budget_exhausted',
  // and the run finished something: job.counts.proposed + job.counts.incomplete + job.counts.failed > 0
  ```
- `AnalyseStep`, for a batch in the `authorize` stage:
  - Two checkboxes, both checked, labelled exactly as in Global Constraints.
  - A required "Permission record" input (max 512, hint as in Global Constraints).
  - The button "Authorize & analyse" is disabled while no purpose is checked or the record is blank. It calls `grant` (step key) and then `startAnalysis` (step key) with the checked purposes. If `startAnalysis` fails after `grant` succeeded, the page shows the failure under the Analyse step only, and a Retry reuses the analysis step key.
- For the `analysing`, `continue` and `retry` stages:
  - It shows the newest job's state and counts, loaded with `api.job(jobId)`, every 3 s while visible.
  - "Cancel analysis" asks for confirmation, then calls `cancelJob`.
  - `retry` shows the reason and a "Retry" button that calls `retryJob`.
  - `ready` shows "Open in review", linking to `#/review?submission=<id>`.
- Automatic continuation:
  - When the newest job satisfies `shouldAutoContinue(job, enabled)`, call `continueJob(job.id, key)` once for that job id. Track it in a `useRef<Set<string>>` so the same job is never continued twice from this page.
  - The page shows "Continuing automatically · run N", where N counts the jobs this page session has continued plus one, next to a "Stop" button. Stop sets `enabled = false` for the page session.
  - When the run finished nothing, it shows "Continue analysis" (manual) with the text "The last run finished no images, so it won't continue by itself."
  - `409 analysis_already_continued` reloads the batch and follows its newest job, and shows no error.

- [ ] **Step 1: Write failing tests.**
  - `autoContinue.test.tsx`, `continues only budget-exhausted runs that made progress`: true for interrupted, `analysis_budget_exhausted` and `proposed: 1`. False when disabled, for `process_interrupted`, for zero progress, and for `completed`.
  - `AnalyseStep.test.tsx`:
    - `authorizes then analyses the whole batch`: the `POST /api/v1/analysis/grants` body equals `{submissionId, entryIds: null, purposes: ['crop_review','exclusion_review'], evidenceRef: 'Release forms, binder 3', materialKind: 'authorized_pilot', expiresAt: null}`. The `POST …/analysis` body equals `{entryIds: null, purposes: ['crop_review','exclusion_review'], mode: 'automatic'}`.
    - `requires a purpose and a permission record`: the button is disabled with both boxes unchecked, and with a blank record.
    - `continues automatically once per job`: the job stub returns interrupted, `analysis_budget_exhausted` and `proposed: 2`. After two poll ticks, exactly one `POST …/continue` has been made, and "Continuing automatically · run 1" shows.
    - `stops continuing when asked`: clicking Stop before the tick means no `POST …/continue`, and "Continue analysis" shows.
    - `treats an already-continued job as success`: `POST …/continue` → 409 `analysis_already_continued`, after which the batch is reloaded and no alert is shown.
    - `offers manual continue after a run that finished nothing`: `proposed`, `incomplete` and `failed` are all 0, so there is no automatic call and the explanatory text shows.
- [ ] **Step 2: Run and see them fail.** `$RUN "$REPO" test:ui ui/src/__tests__/autoContinue.test.tsx ui/src/__tests__/AnalyseStep.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all UI tests, typecheck:ui and lint.** Expected: PASS and clean.
- [ ] **Step 5: Commit.** `git commit -m "feat(US-100): authorize and analyse a batch, continuing automatically while open"`.

### Task 10: End-to-end browser test, docs and full verification

**Files:**
- Create: `studio-media-server/test/browser/wizard.spec.ts`
- Create: `studio-media-server/docker/browser-test/Dockerfile`, `studio-media-server/scripts/check-browser-in-docker.sh`
- Modify: `studio-media-server/.dockerignore` (ignore `docker/browser-test`), `studio-media-server/README.md`

**Interfaces:**
- Consumes: `createBrowserFixture()` and `makeZip(entries)` from `test/browser/fixture.ts` and `src/__tests__/archiveFixtures.ts`. Use the fixture's licensed images, as `review.spec.ts` does.

- [ ] **Step 1: Write `wizard.spec.ts`,** in serial mode with its own fixture.
  - `adds a batch from a ZIP and opens it in review`:
    1. Log in at `/review/`; the Batches page shows.
    2. "+ New batch"; create a photographer "Wizard photographer" and a project "Wizard project" inline.
    3. Choose a ZIP written to the fixture's temporary folder, holding two fixture images; Start upload.
    4. Wait for "Import", click it, and wait for "2 imported".
    5. Authorize & analyse with record "Browser fixture".
    6. Wait up to 240 s for "Open in review", click it, and expect the review list to show 2 images for that submission.
  - `resumes an upload after a reload`: in the browser, delay `PATCH` responses by 1 s after the first piece (`page.route`), using a ZIP over 8,388,608 bytes. Reload after the first piece is committed, log in, open the batch, choose the same file, and expect the upload to complete with the server's `committedBytes` equal to the file size.
- [ ] **Step 2: Typecheck.** `$RUN "$REPO" typecheck:browser`. Expected: clean.
- [ ] **Step 3: Build the browser harness.** Playwright runs the service natively, and the workers need a systemd user manager, bubblewrap and cgroup v2. On bananas that only exists inside the studio container under the `studio-media-container` AppArmor profile.
  - `docker/browser-test/Dockerfile`: `FROM studio-media:local`, `USER root`, `RUN /opt/node/bin/npx playwright install --with-deps chromium`, with `PLAYWRIGHT_BROWSERS_PATH=/opt/playwright`.
  - `scripts/check-browser-in-docker.sh`:
    1. Build that image.
    2. Start it detached with the same privileges as `compose.yml`: `--privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --security-opt apparmor=studio-media-container --tmpfs /run --tmpfs /run/lock`. Pass a throwaway `STUDIO_MEDIA_STUDIO_ID` and `STUDIO_MEDIA_ADMIN_SECRET`, and mount a writable copy of the sources at `/w` with a linked `node_modules`, as in `$RUN`.
    3. Wait for `systemctl is-system-running` to report `running` or `degraded`.
    4. Run `npm run build && npm run test:browser` as uid 10001, with `XDG_RUNTIME_DIR=/run/user/10001`, `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/10001/bus` and `PLAYWRIGHT_BROWSERS_PATH=/opt/playwright`.
    5. Remove the container.
  - **Timebox:** if after two attempts the harness can't start the fixture service with available workers, stop. Report the exact failure to the owner, and keep the browser checks as manual checks in Task 11.
- [ ] **Step 4: Run the browser tests on bananas,** with `ssh bananas.trailoff.net` running the script against a copy of the branch. Expected: `wizard.spec.ts` and the existing `review.spec.ts` pass.
- [ ] **Step 5: README.** Add a "Batches and Status pages" section after "Private visual review". It covers the flow, the stage table, that resuming needs the same ZIP, automatic continuation and its Stop control, and that the secret must be re-entered after every reload. Remove the README's statement that browser intake remains pending.
- [ ] **Step 6: Full verification.**
  - Run `$RUN "$REPO"` with each of: `test`, `test:ui`, `typecheck`, `typecheck:ui`, `typecheck:browser`, `lint` and `build`.
  - Run `$COMPOSE_CHECK`.
  - From the repo root, run `npm test` for the extension suite. It must be unchanged: 467 files, 5215 passed, 1 skipped.
  - Expected: all pass. Record the counts in the commit message body.
- [ ] **Step 7: Commit.** `git commit -m "test(US-100): end-to-end wizard browser test and docs"`.

### Task 11: Roll out on bananas and record the live check (with the owner)

**Files:**
- Create: `docs/manual-testing/2026-12-<dd>-studio-setup-wizard.md`
- Modify: `docs/specifications/USER_STORIES.md` (US-100 status and ticks), `docs/superpowers/specs/2026-12-17-studio-setup-wizard-design.md` (status line)

- [ ] **Step 1: Ask the owner** which host names they'll type in the browser (for example `bananas.trailoff.net`, an IP), and whether to merge first or deploy the branch.
- [ ] **Step 2: Deploy.**
  1. On bananas, `git checkout -- studio-media-server/compose.yml studio-media-server/src/http/originGuard.ts` to drop the uncommitted LAN workaround. Confirm with the owner first; it's their change.
  2. Check out the branch.
  3. In `.env`, set `STUDIO_MEDIA_HOST_ADDR=0.0.0.0` and `STUDIO_MEDIA_ALLOWED_HOSTS=<their names>`. `COMPOSE_FILE` is already set.
  4. `docker compose up --build -d`. The build takes a while.
  5. Confirm the container is healthy and the profile is `studio-media-container`.
- [ ] **Step 3: Check from the laptop.** `curl` `/healthz` with each allowed name → 200, with an unlisted `Host` → 403. `/review/` loads from the laptop's browser.
- [ ] **Step 4: The owner runs a real batch** from another machine: new batch → upload → import → authorize & analyse → open in review. Record in the manual-testing page the sizes, image counts, the times for upload, import and analysis, how many automatic continuations ran, and anything confusing. Mark checks not performed as pending.
- [ ] **Step 5: Update US-100.** Tick each criterion with its proving tests, or the manual record. Set the status line to implemented and add the revision-history row. Then commit: `git commit -m "docs(US-100): live check on bananas"`.
