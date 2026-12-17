# Studio setup wizard: from a ZIP to images ready for review

**Status:** approved by the owner, 2026-12-17. User story: US-100 (in `docs/specifications/USER_STORIES.md`; copy at the end of this document).

## Intent

The owner can't get the studio media server to do anything useful. Everything between "the container is
running" and "images are in the review page" is API-only: photographers, projects and submissions are
created with hand-written `fetch`/curl calls, the ZIP is sent with a tus client, and the import,
authorization and analysis steps each need IDs copied from earlier responses. On bananas no submission
has ever been created.

The first real batch is a backlog of head shots and wider body shots, added over days and months. The
end goal, built in later pieces of work, is browsing those photos grouped by model and by location, with
cover photos, and shaping the groups by hand. This wizard is the first of three pieces:

1. **This design:** get a batch uploaded, imported and analysed from the browser, on the LAN.
2. Later: browse and group by hand (model and location groups, covers, moving photos between groups).
3. Later: suggestions ("looks like model X", "looks like location Y") that the owner confirms. Face
   matching across the studio needs participant opt-in under the approved proposal; that decision
   belongs to piece 3.

Success for this piece: the owner opens the studio page from another machine on the LAN, adds a batch
from a ZIP on that machine, and ends in the review page with the batch's images analysed, without a
terminal.

## Goals

- Add a batch (one ZIP, up to 1 GB) from the browser: choose or create the photographer and project,
  upload with pause and resume, import, authorize, start analysis, open the result in review.
- Show every batch with its current stage and the one next action, so work can stop and resume days
  later.
- Show at a glance whether the server can import and analyse, in plain words, with what to do if not.
- Reach the page from other machines on the LAN without disabling the server's host checks.

## Non-goals

- Grouping, browsing by model or location, cover photos and suggestions (pieces 2 and 3).
- First-time server setup: generating the studio ID and secret, writing `.env`, starting Compose. The
  server needs these before it can serve a page; the README keeps covering them.
- Per-image labelling during the wizard (profile, permission or location per photo). Analysis doesn't
  need it: an image is eligible once its import completed and its submission isn't withdrawn
  (`pilotAuthorizations.eligible`). Labelling belongs to piece 2.
- Manifest folder mappings and import defaults beyond "this ZIP has a `manifest.csv`" (below).
- HTTPS. Over the LAN this is plain HTTP; see Constraints.
- Multiple users or photographer-facing accounts. This remains one trusted operator.

## Anti-goals

- Weakening the server's protection against other websites. LAN access must keep the Host/Origin
  checks; it names the extra hosts allowed and accepts nothing else.
- Keeping the operator secret anywhere but React memory. No cookies, `localStorage`,
  `sessionStorage` or URLs, as the README requires today.
- Silent destructive actions. Cancelling an upload or withdrawing a batch always asks first.
- Duplicate batches from retries. A lost response or a double click must not register a second
  submission or start a second analysis.

## Constraints

- **Security model** (README, "Private visual review"): Bearer credential on every non-health request,
  restrictive CSP (`default-src 'self'`; `connect-src 'self'`), no CORS, credential in memory only, so a
  page reload needs the secret again.
- **Plain HTTP on the LAN:** the secret crosses the network in every request header. The owner accepted
  this for a trusted home network. The UI and README say so where LAN access is configured.
- **Existing API contracts stay as they are,** apart from the continuation guard in §2. Mutations need a UUID `Idempotency-Key` and exact
  fields. Submission registration needs `declaredBytes` (1 to 1,000,000,000). Only one upload can be
  active per studio (`409 studio_upload_active`). Uploads use tus core only: `HEAD` and `PATCH`, at
  most 4 MiB per `PATCH`, `Tus-Resumable: 1.0.0`,
  `Content-Type: application/offset+octet-stream`, and a 30 s idle / 120 s total deadline per `PATCH`.
- **Import and analysis lanes:** one active import plus four queued; analysis and renders share one
  active job plus four queued. Grants require a completed import (`409 submission_not_eligible`).
- **Existing UI stack:** React 18, Vite, no router library, no upload library. Tests: Vitest for server
  and UI, Playwright for browser checks.
- **Don't break existing behaviour:** the review page, its tests and the Docker acceptance checks keep
  passing. The compose contract check keeps localhost-only publishing as the default.

## Approaches

| Approach | Trade-off | Decision |
| --- | --- | --- |
| **Extend the existing review app** with Batches and Status areas | Same server, login, API client and security rules; the wizard ends where review starts | **Chosen by the owner** |
| A page in the Chat Bridge extension | The studio server deliberately refuses other origins and is kept separate from Chat Bridge | Dropped |
| A separate setup app served by the studio server | Duplicates login and API code for no gain | Dropped |
| A guided command-line script | Least work, but not the UI the owner asked for | Dropped |

LAN access, as chosen by the owner: `.env` lists allowed host names, replacing the uncommitted change on
bananas that turns the loopback check off. The alternative, an SSH tunnel per session, was declined.

## Design

### 1. LAN access

- New setting `STUDIO_MEDIA_ALLOWED_HOSTS`: comma-separated host names or IP literals, without ports or
  wildcards, case-insensitive, at most 16 entries. Default empty, which keeps today's loopback-only
  behaviour. Invalid entries stop startup with a config error, like the other settings.
- `requireLoopbackOrigin` (rename to fit, for example `requireAllowedOrigin`) accepts a `Host`, and an
  `Origin` when present, whose host name is loopback **or** in the list. Every other rule stays: a
  single `Host` header, port equal to the bound port, no credentials, path or query in `Host`, `Origin`
  host equal to `Host`, `http:` only, and the `Sec-Fetch-Site: cross-site` mutation rule.
- `compose.yml` publishes on `${STUDIO_MEDIA_HOST_ADDR:-127.0.0.1}`, so localhost stays the default.
  `check-compose-config.mjs` changes from "loopback only" to "loopback by default". It checks that an
  unset `STUDIO_MEDIA_HOST_ADDR` resolves to `127.0.0.1`, and that no other host mount or port appears.
- Bind rules in `config.ts` are unchanged: native mode stays loopback-only, and container mode binds
  `0.0.0.0` inside the container.
- README: a "Reaching the studio from your LAN" section with the two settings, the plain-HTTP warning,
  and the `curl` check for an allowed and a refused host.
- After this ships, the bananas checkout drops its uncommitted `compose.yml` and `originGuard.ts`
  changes and sets the two settings in `.env` instead.

### 2. Server additions

All are operator-authenticated, read-only, paginated like the existing lists (`after`, `limit` 1–100),
and documented in the README API table.

- `GET /api/v1/photographers` and `GET /api/v1/projects`: `{ items, nextAfter }` in creation order.
- `GET /api/v1/batches?after=0&limit=50`: one summary per submission, newest first, so the Batches page
  needs one request per page instead of four per batch. Each item contains:
  - the submission's ID, name, `createdAt` and `declaredBytes`;
  - the photographer and project, with ID and name;
  - the upload: state, committed bytes and failure code, or `null`;
  - the import: ID, state, counts of imported, rejected and ignored entries, and whether
    acknowledgement is pending; or `null`;
  - authorization: the active purposes;
  - the latest analysis job for the submission: ID, state, entry count and reason code, or `null`;
  - `withdrawn`.
  
  It reads existing tables only. Its exact field names are the builder's call, but it must not expose
  file names, claims or anything hidden after withdrawal.
- `GET /api/v1/submissions/:id/analysis?after&limit`: the submission's analysis jobs, newest first.
  The page finds a running job again after a reload from this, because today a job can only be read
  by an ID the page has to remember.
- One behaviour change: `POST /api/v1/analysis/jobs/:id/continue` refuses a job that already has a
  continuation (`409 analysis_already_continued`); see §3, step 5.

### 3. Pages

The app gets a top navigation: **Batches** (the default after login), **Review** (today's workspace)
and **Status**. The current hash selects the page (`#/batches`, `#/batches/<submissionId>`,
`#/review?submission=<id>`, `#/status`). That needs no server routing change, keeps IDs out of server
logs, and never carries the credential. The review page reads `submission` to prefill its existing
submission filter.

**Status page.** It shows health, intake space, import workers and each analysis stage. Each reason code
maps to a sentence and a next step. For example, `worker_isolation_unavailable` reads "The import
sandbox can't start on this host"; on Ubuntu 23.10+ hosts it points to the README section from
BUG-028. A Status badge in the top bar turns amber when import or any analysis stage is unavailable.

**Batches page.**

```
Batches                                         [+ New batch]   Status ● ready
──────────────────────────────────────────────────────────────────────────────
Spring set · Jane        Uploading 640 MB of 1 GB (paused)        [Resume upload]
Backlog 2019 · Studio    Imported 212 images, 3 skipped           [Authorize & analyse]
Rooftop · Jane           Analysing 120 of 212                     [View progress]
Beach · Alex             Ready · 212 images                       [Open in review]
```

The next action for each stage:

| Stage | Next action |
| --- | --- |
| Registered, no upload | Upload ZIP |
| Uploading or paused | Resume upload |
| Verifying | (wait) |
| Failed or rejected upload | Show reason, then "Start a new batch with this ZIP" |
| Verified, not imported | Import |
| Importing | View progress |
| Imported with issues, not acknowledged | Review issues |
| Imported, not authorized | Authorize & analyse |
| Analysing | View progress |
| Analysis stopped with unfinished images (`analysis_budget_exhausted`) | Continue analysis |
| Analysis interrupted for another reason | Show reason, then Retry |
| Analysed | Open in review |

**Batch page / new-batch flow.** A new batch and an existing batch's detail are the same page, with one
section per step. Completed steps collapse to a summary line, the current step is open, and later steps
are greyed.

1. **Who and what.** Photographer and project: choose one from the list, or "+ New", which creates it
   inline. Batch name defaults to the ZIP's file name without `.zip`.
2. **Upload.** Choose the ZIP. The page checks its size against 1,000,000,000 bytes and shows the
   limit in those words, then registers the submission, allocates the upload and sends it (§4). It
   shows a progress bar, Pause and Cancel; Cancel asks first and calls `DELETE …/upload`. If another
   batch's upload is active, it says which one and offers to open it.
3. **Import.** It has one option: "This ZIP includes a manifest.csv". Off sends `manifestPath: null`;
   on sends `manifest.csv`. The page polls the import, then shows imported, rejected and ignored counts.
   Rejected and ignored entries are listed with plain reasons. Completed-with-issues needs
   **Acknowledge**, which explains that this starts the 48-hour countdown for deleting the source ZIP.
4. **Authorize.**
   - Purposes are two checkboxes, both on by default. "Face crops (for grouping by model)" is
     `crop_review`; "People masked out (for grouping by location)" is `exclusion_review`.
   - "Permission record" is the grant's `evidenceRef`, required, at most 512 characters. Its hint:
     "where the models' permission for these photos is recorded, for example 'Release forms, binder 3'".
   - Material is `authorized_pilot`, with no expiry. The grant covers every image in the submission
     (`entryIds: null`).
5. **Analyse.** Start automatic analysis for every eligible image in the submission (`entryIds: null`)
   with the authorized purposes. Show job progress with the existing outcome list. When the job ends,
   show **Open in review**, which goes to `#/review?submission=<id>`.

   An analysis job has a one-hour budget, excluding time in the queue, and up to 120 s per image. A
   large batch can stop with `analysis_budget_exhausted` and unfinished images. The page then offers
   **Continue analysis** (`POST /api/v1/analysis/jobs/:id/continue`), which starts a new job for the
   unfinished images and keeps their checkpoints. Other interruptions offer **Retry**
   (`…/retry`), and a running job can be cancelled after a confirmation (`…/cancel`).

   **Automatic continuation (owner's choice, 2026-12-17).** While a batch's page is open, the page
   continues the batch's newest job by itself when it stops with `analysis_budget_exhausted`. This
   changes the earlier design's manual-only continuation, for this page only. Rules:
   - It continues only for that reason code. Any other interruption waits for the owner.
   - It stops, and shows the button instead, if the run that just ended finished no image. That
     prevents a loop on images that can never finish.
   - The page shows "Continuing automatically · run N", with a Stop control that turns it off for this
     page session.
   - With the page closed nothing continues; the Batches page shows "Continue analysis".
   - **Server guard (my call):** `POST …/continue` on a job that already has a continuation returns a
     new `409 analysis_already_continued`. A replay with the original key still returns the same child.
     Today a parent stays `interrupted` after it's continued, so two open tabs could otherwise each
     start a run for the same unfinished images. The wizard also only ever continues the newest job of
     the batch.

Steps 4 and 5 are one action, "Authorize & analyse", with the authorization form shown first. They stay
separate steps on the page so a failure in either says which one failed.

### 4. Browser upload

- A small client in `ui/src/` speaks only what the server supports: `HEAD` for the committed offset,
  then sequential `PATCH` requests of at most 4 MiB, read with `File.slice`. No new library.
- After a lost response, a timeout or a `409` with a stale offset, it re-reads the offset with `HEAD`
  before sending again, as the README requires, and retries with backoff. It stops on `410` (cancelled
  or expired) or on authorization failures.
- Pause stops after the current piece. Closing the page loses the `File`. To resume, the batch page asks
  the owner to choose the same ZIP again. It checks the size against `declaredBytes`, and the
  file name and modified time against values kept in memory for this page session, then continues from
  the offset `HEAD` returns. The server can't check that the bytes are the same file until import, so a
  wrong file is reported then.
- No checksum is declared. Hashing a 1 GB file in the browser needs the whole file in memory with
  WebCrypto. The server's `actualSha256` is shown after verification instead.
- Each step's `Idempotency-Key` is created once and kept with that step's pending state in memory. A
  retry or double click reuses it, so the server returns the same submission, import or job. A reload
  between "register" and "allocate" leaves a registered batch without an upload. The Batches page
  shows it as "Upload ZIP", so nothing is duplicated.
- Progress shows bytes committed by the server, not bytes sent.

### 5. Errors

Every API error code the wizard can receive maps to a sentence and an action, in one table in the UI
code that tests cover. A `401` or `403` logs out, as the review page does today. Network failures keep
the page's state and offer Retry.

## Testing

- **Server (Vitest):**
  - the allowed-hosts setting: parsing, rejection of bad values, and the default unchanged;
  - the host check: loopback, a listed host, an unlisted host, a mismatched `Origin`, duplicate
    headers, wrong ports;
  - each new read endpoint: authentication, pagination, field contents, and withdrawn batches
    revealing nothing extra;
  - a second continuation of the same job is refused, while a replay with the original key still
    returns the child.
- **UI (Vitest):**
  - the next-action table;
  - the upload client against a fake server: resume after a lost response, stale offset, `410`, pause;
  - automatic continuation: it continues only on `analysis_budget_exhausted`, stops after a run that
    finished nothing, and Stop turns it off;
  - each step's form validation;
  - error-code messages;
  - the hash pages and the review prefill.
- **Browser (Playwright, Linux):** the full flow with a synthetic ZIP and the existing fixture images,
  from login through "Open in review". Also a reload mid-upload followed by resuming with the same
  file.
- **Compose check:** default publishing is loopback, and a set `STUDIO_MEDIA_HOST_ADDR` is accepted.
- **Manual record:** a `docs/manual-testing` page for the first real run on bananas from another LAN
  machine, written when it's done.

## Left to the builder

- Component structure, file names, CSS and copy, within the layouts above.
- The `/api/v1/batches` field names and query; whether `limit` defaults to 50 or 100.
- Poll intervals, as long as hidden tabs back off like the review page does.
- Retry backoff timings for uploads.
- Where the step-to-action and error-code tables live.

## User story (approved)

### US-100: Add a Photo Batch to the Studio from the Browser

> **Status: APPROVED 2026-12-17 — not yet implemented.** Design:
> `docs/superpowers/specs/2026-12-17-studio-setup-wizard-design.md`.

**As a** studio operator, **I want** to add a ZIP of photos to the studio media server from my browser
on the LAN and follow it through to review, **so that** I can process a photo backlog without writing API
calls.

#### Description

The review app gains Batches and Status pages. A batch is one ZIP for one photographer and project. The
Batches page shows each batch's stage and next action. The batch page walks through choosing the
photographer and project, uploading with pause and resume, importing, authorizing and starting analysis,
then opens the batch in review. The server accepts requests for host names listed in `.env`, so the page
works from other machines on the LAN.

#### Acceptance criteria

1. With `STUDIO_MEDIA_ALLOWED_HOSTS` and `STUDIO_MEDIA_HOST_ADDR` set, the page loads and works from
   another LAN machine using a listed host name. Requests naming an unlisted host, or sent from another
   website, are refused. With neither set, behaviour is unchanged (localhost only).
2. After login the Batches page lists every batch, newest first, with its photographer, project, stage
   and one next action from the table in the design.
3. A new batch can be created by choosing or creating a photographer and project, then choosing a ZIP up
   to 1,000,000,000 bytes. A larger file is refused before upload, with the limit stated.
4. The upload shows server-confirmed progress, can be paused and resumed, and continues from the
   server's offset after a lost response. After a page reload it continues once the same ZIP is chosen
   again.
5. Retrying any step or clicking twice never creates a second submission, import, authorization or
   analysis job.
6. Import runs with or without a manifest, as chosen. The result shows imported, rejected and ignored
   counts with reasons, and a with-issues result can be acknowledged.
7. "Authorize & analyse" grants the chosen purposes for every image in the batch with the entered
   permission record, starts automatic analysis, and shows progress. That progress is still shown after
   a reload. While the batch's page is open, a job that runs out of time continues automatically for
   its unfinished images, unless the last run finished none. A job is never continued twice.
8. When analysis ends, "Open in review" opens the review page filtered to that batch.
9. The Status page shows intake space, import and each analysis stage in plain words, with a next step
   for each unavailable reason. The top bar shows when something is unavailable.
10. Cancelling an upload asks first. The operator secret is never stored outside page memory or placed
    in a URL.
11. Existing review-page behaviour and its tests are unchanged.

#### Definition of done

- Every criterion is covered by committed tests (server, UI or browser), or listed as a manual check.
- `npm test`, `npm run test:ui`, typecheck (server, UI, browser), lint, build and `npm run test:browser`
  pass in `studio-media-server`. The compose contract check passes.
- README covers LAN access, the Batches and Status pages, and the new read endpoints.
- The bananas checkout runs the shipped LAN settings instead of its uncommitted changes.
- A manual-testing record shows a real batch taken from upload to review on bananas from another LAN
  machine.
