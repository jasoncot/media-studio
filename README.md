# Media Studio

A separate operator service for registering projects, photographer credits, and studio submissions, then receiving their bytes through resumable uploads. Each deployment owns one studio UUID and its own SQLite data directory. It does not read Chat Bridge captures or the profile catalog.

This implements milestones 1–3 and the technical detection/review workflow of milestone 4 of the [studio media roadmap](docs/superpowers/plans/2026-10-30-studio-media-roadmap.md). Registration starts at `awaiting_upload`. A completed transfer reaches `bytes_verified` after stored length and SHA-256 checks; this says nothing about ZIP contents, image safety, or permissions. A separate import validates ZIP contents and retains supported originals with explicit reports and review metadata. Analysis runs only with separate purpose grants. This service remains an internal loopback pilot; representative studio quality and operating acceptance remain pending.

[Existing deployment and migration notes](docs/migration.md) · [Studio setup story](docs/specifications/USER_STORIES.md) · [Docker setup](#docker-development-deployment)

## Requirements and setup

Use Node `>=24.18.0 <25`. Run these commands from the repository root for a new studio.

```sh
npm ci
cp .env.example .env
node --input-type=module -e "import {randomUUID,randomBytes} from 'node:crypto'; console.log('Studio UUID:',randomUUID()); console.log('Administrator secret:',randomBytes(32).toString('hex'))"
```

Save the generated UUID and secret in `.env`, and set `STUDIO_MEDIA_DATA_DIRECTORY` to a new dedicated absolute directory, such as `/absolute/private-data/studio-a`. The secret must have at least 32 bytes and contain only printable, non-space ASCII characters for the Bearer header. There is no default credential. Do not commit `.env` or copy credentials between studios.

Build and start:

```sh
npm run build
node --env-file=.env dist/main.mjs
```

`npm start` also works when these variables are already exported into the environment; it does not load `.env` itself. Startup prints one JSON line containing `event: "studio_media_ready"` and the bound URL. Use that URL if port 0 was selected. A failed startup prints only `studio_media_start_failed`; check Node version, configuration, directory ownership, studio identity, and port availability.

The default address is `http://127.0.0.1:8792`. The only supported bind hosts are `127.0.0.1` and `::1`; Docker Compose binds `0.0.0.0` inside its container. Every request must name a loopback host, or a host listed in `STUDIO_MEDIA_ALLOWED_HOSTS` (see [Reaching the studio from your LAN](#reaching-the-studio-from-your-lan)), in its `Host` and any `Origin` header. Health routes are public and contain no studio metadata; every other route requires `Authorization: Bearer <administrator secret>`, including tus HEAD/OPTIONS/PATCH. No browser session, cookie authentication, public host binding, or permissive CORS is provided.

`STUDIO_MEDIA_INTAKE_QUOTA_BYTES` defaults to **10,737,418,240 bytes (10 GiB)** and must be a decimal safe integer >=1,000,000,000. It bounds reserved archive bytes, including completed archives waiting for import. Admission reserves the full declaration and separately checks filesystem free space, leaving **1,073,741,824 bytes (1 GiB)** of headroom. Writes also check headroom and handle storage errors. These checks do not reserve physical filesystem blocks against other applications.

The directory contains `db/studio.sqlite` and a separate `db/ownership.sqlite` lifetime lock. The studio ID and initial schema commit together and the identity is checked on subsequent opens, so interrupted initialization can retry without leaving a half-initialized identity. Keep the same UUID when restarting; choose a different directory for another studio. Do not point this service at the catalog volume. Symlinked storage paths and catalog directories are rejected. Only one service may own a data directory; a stopped or killed process releases its operating-system lock.

Private files live at `intake/<server-uuid>.bin` (directory 0700, files 0600), outside any public web path. Contributor labels never become storage paths. Startup rejects unknown entries, symlinks, non-regular files, and unsafe permissions. Directory fsync must work. The SQLite journal is authoritative for offsets: bytes are fsynced before their offset commits, and uncommitted tails are removed on restart. A missing/shorter acknowledged file becomes `failed`; it is never recreated as an empty resumable resource.

Use a private directory controlled exclusively by the operator. This pilot does not protect against a local actor concurrently replacing filesystem paths between validation and open; host-level access controls remain part of the operating boundary.

## Register synthetic metadata

With the service running on its default port, run this from another terminal in the repository root. It reads the secret from `.env` without putting the secret in the command text:

```sh
node --env-file=.env --input-type=module <<'JS'
import {randomUUID} from 'node:crypto';
const base = 'http://127.0.0.1:8792';
async function post(path, body, key = randomUUID()) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.STUDIO_MEDIA_ADMIN_SECRET,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(body),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}
const {photographer} = await post('/api/v1/photographers', {name: 'Synthetic photographer'});
const {project} = await post('/api/v1/projects', {name: 'Synthetic project'});
const key = randomUUID();
const input = {
  photographerId: photographer.id,
  projectId: project.id,
  name: 'Synthetic image batch',
  declaredBytes: 100,
};
console.log(await post('/api/v1/submissions', input, key));
console.log(await post('/api/v1/submissions', input, key)); // same submission, replayed: true
JS
```

This creates metadata, not an upload. Names are display labels, never disk paths. Creating two photographers with the same label creates separate records; the service does not infer that they are the same author.

## API

| Method and path | Request / result |
| --- | --- |
| `GET /healthz`, `GET /readyz` | Public `{ "status": "ok" }` after startup |
| `POST /api/v1/photographers` | `{ name }` → 201 `{ photographer }` |
| `POST /api/v1/projects` | `{ name }` → 201 `{ project }` |
| `GET /api/v1/photographers?after=0&limit=100`, `GET /api/v1/projects?after=0&limit=100` | `{ items, nextAfter }` in creation order; each item is `{ id, name, createdAt }`; pass a non-null `nextAfter` as the next `after` |
| `GET /api/v1/batches?after=0&limit=50` | `{ items, nextAfter }`, newest batch first; `after=0` starts from the newest, otherwise pass the previous page's `nextAfter`; `limit` 1–100, default 50. Each item is one submission's progress: who and which project, upload, import counts, active pilot purposes, the newest analysis job, and `withdrawn`. States and counts only: no import settings, file names or claims |
| `GET /api/v1/batches/<submissionId>` | `{ batch }` for one submission; 400 `invalid_submission_id`, 404 `submission_not_found` |
| `POST /api/v1/submissions` | `{ projectId, photographerId, name, declaredBytes, declaredSha256? }` and UUID `Idempotency-Key` → 201 `{ submission, replayed }` |
| `GET /api/v1/submissions?after=0&limit=100` | `{ items, nextAfter }`; use a returned non-null `nextAfter` as the next cursor |
| `GET /api/v1/submissions/:id` | `{ submission }`, or 404 |
| `PUT /api/v1/submissions/:id/upload` | `{}` → 201 `{ upload, replayed: false }`; retry → 200 with the same upload and `replayed: true` |
| `GET /api/v1/submissions/:id/upload` | `{ upload }`, or `{ upload: null }` before allocation; unknown submission 404 |
| `DELETE /api/v1/submissions/:id/upload` | Cancel/remove retained bytes → 204; safe to repeat |
| `GET /api/v1/intake/capacity` | `{ limitBytes, reservedBytes, availableBytes, activeUploadId }`; availableBytes is budget remaining, not free disk |
| `OPTIONS /api/v1/uploads`, `OPTIONS /api/v1/uploads/:id` | Authenticated tus 1.0.0 capabilities; total maximum 1,000,000,000 bytes |
| `HEAD /api/v1/uploads/:id` | Tus committed `Upload-Offset` and registered `Upload-Length` |
| `PATCH /api/v1/uploads/:id` | Tus append, at most **4,194,304 bytes (4 MiB)** per request; 204 with durable `Upload-Offset` |

Metadata POST and allocation PUT bodies must be JSON and at most 16,384 bytes, completed within five seconds. Labels must be nonempty after trimming, contain no C0/DEL controls, and have at most 128 Unicode code points. Unknown fields are rejected, including client-supplied studio IDs, record IDs, state, or source kind.

`declaredBytes` must be an integer from 1 through **1,000,000,000** (GB means decimal bytes). An optional `declaredSha256` must be 64 lowercase hexadecimal characters. It remains unverified until final byte verification compares it with the streamed stored hash. Successful registration gives no assurance of image permissions, ZIP validity, or actual uploaded size.

A submission key is scoped to this studio workspace. Repeating a normalized request with its original key returns the original submission and `replayed: true`, including after restart. Different input with that key returns 409 `idempotency_conflict`. Preserve keys in the client if retrying; do not generate a new one for each network attempt. Photographer/project creation does not have this retry contract.

Pagination uses ascending insertion sequence, so equal timestamps do not skip records. `after` must be a non-negative safe integer; `limit` is 1–100 and defaults to 100. An exact full page may have a final empty page. Responses are not cached. Application errors use `{ "error": "code" }` without SQL, stack traces, or credentials; tus errors use protocol status/headers and may have a plain-text body.

## Resuming and managing transfers

Allocate with PUT, retain its `upload.uploadPath`, and use tus core HEAD/PATCH on that resource. A tus client can receive this URL through `uploadUrl`; disable creation fallback because this service does not support tus Creation. Supply the Bearer header on every request. HEAD/PATCH require `Tus-Resumable: 1.0.0`; PATCH also requires `Content-Type: application/offset+octet-stream` and one canonical decimal `Upload-Offset`. Offsets such as `1abc`, negative numbers, fractions, duplicate headers, deferred lengths, and compressed request bodies are rejected. The body ceiling applies to chunked requests too. No archive GET, tus POST, direct downloads, or tus extensions are enabled.

Only one upload can be allocating/uploading/verifying at a time. Pausing retains that slot; another allocation returns 409 `studio_upload_active`. Simultaneous mutations return 409 `upload_busy`. After a lost response or disconnect, use HEAD rather than assuming whether the last chunk committed. A stale offset returns 409 without appending bytes. Each PATCH has a 30-second idle and 120-second total deadline. Node configures headersTimeout=10 seconds; enforcement also depends on its connection-check interval, so this is not an exact wall-clock cutoff.

The final 204 confirms durable bytes; verification can still be running. Poll the JSON status until it reaches `bytes_verified`, `rejected`, or `failed`. The status contains committedBytes, actualSha256, failureCode, expiresAt, and a relative upload path. A declared checksum mismatch produces `rejected` / `sha256_mismatch`. Without a declared checksum, actualSha256 identifies the stored bytes; it does not prove they equal the contributor's original file. Submission reads and registration replay show the current upload state.

Incomplete uploads expire seven days **from allocation**, with sweeps at startup, before admission, and every minute. Expired resources cannot resume while awaiting cleanup. Cancelled/expired HEAD/PATCH returns 410. Cancellation or expiry commits a deletion intent before unlinking; the reservation is released only after the deletion and directory fsync. Failed deletion remains `deleting` and is retried. Verified, rejected, and failed uploads retain their reservation until explicit cancellation; completed imports use the ZIP retention policy below.

Allocation retry always returns the same resource, including a terminal tombstone. To start again after cancellation, expiry, rejection, or failure, register a new submission with a new registration key. Reducing the configured quota below existing reservations stops startup. For a failed byte file, preserve the status/failure record for investigation before cancelling; startup with unsafe or unknown entries requires operator inspection of the private directory.

Stop with SIGINT or SIGTERM. Shutdown rejects new work, aborts incomplete bodies, drains HTTP, stops import workers and lifecycle cleanup, stops intake/verification, and closes/checkpoints SQLite before releasing ownership. Committed metadata and acknowledged offsets survive restart; interrupted verification is scheduled from durable state. Do not delete an ownership file to bypass a running process.

## Import and metadata review

All routes below require the operator Bearer header. Mutations require a UUID `Idempotency-Key`, JSON <=16,384 bytes within 5 seconds, and the exact documented fields. Original images have no HTTP download route.

| Method/path | Body/result |
| --- | --- |
| `POST /api/v1/submissions/:id/import` | `{settings}` → 202 `{import,replayed}`; replay 200 |
| `GET /api/v1/submissions/:id/import` | `{import}` or null before import |
| `GET /api/v1/imports/:id` | `{import}` with inventory completeness, counts, revision, cleanup and reason |
| `GET /api/v1/imports/:id/entries?after=0&limit=100` | `{items,nextAfter}`, stable ordinal cursor; claims and current review |
| `POST /api/v1/imports/:id/retry` | `{}` → resume the same job from saved checkpoints |
| `POST /api/v1/imports/:id/cancel` | `{}` → 202 `{import}`; stops import, retains source ZIP |
| `POST /api/v1/imports/:id/acknowledgements` | `{expectedReportRevision}` → first acknowledgement/retirement timestamps |
| `POST /api/v1/media/references` | `{kind,ref,name?}`; kind profile/permission/scene; explicit local reference |
| `GET /api/v1/media/references?kind=profile&after=0&limit=100` | `{items,nextAfter}`, creation sequence |
| `PUT /api/v1/import-entries/:id/review` | `{expectedRevision,disposition,profileRefs,permissionRef,assetRole,sceneRef}` |
| `POST /api/v1/submissions/:id/media-withdrawals` | `{}` → 202 `{submissionId,importId,cleanupPending,replayed}` |
| `GET /api/v1/import-capacity` | Worker availability/reason, original budget/charges, active/queued counts |

Settings default to `{manifestPath:'manifest.csv',defaults:{profileRef:null,permissionRef:null},folders:[]}`. Supply JSON double quotes in actual requests. Set manifestPath=null to disable it, or use a canonical archive-relative path. Folder mappings are `{path,profileRef,permissionRef}`, at most 100, longest complete segment prefix first. Repeating normalized settings returns the same job even after ZIP retirement; changed settings conflict. UUID keys share an operation/request namespace. Interrupted jobs can resume explicitly after at most two automatic transient retries; a changed importer fingerprint leaves them interrupted for operator action. No import generations or silent re-import are supported.

`bytes_verified` describes stored upload bytes. Import states separately describe queued/active/waiting/interrupted/completed/completed_with_issues/rejected/cancelled/withdrawn work. Reports distinguish incomplete inventories, zero supported images, rejections, ignored payloads, unresolved declarations and pending reviews. A completed image can still need metadata review. These counts never claim verified unique people.

CSV is strict UTF-8 with optional BOM, <=1,048,576 bytes, <=100,000 data rows and <=4,096 UTF-8 bytes per serialized record excluding its CRLF/LF. Required headers: `path,profile_ref,permission_ref`; optional: `sha256,asset_role,scene_ref`. Baseline rows use asset_role=scene_baseline and may leave profile/permission blank; those blanks do not inherit defaults. Missing references, conflicting rows/folders, hashes and targets remain review conflicts. Source claims stay immutable. Review disposition is accepted/excluded, profileRefs has <=100 distinct declared references, nullable permissionRef/sceneRef, assetRole source/scene_baseline. Revision starts at 0; stale edits conflict, old-key retries return their original revision.

Profiles and baseline roles are image-level declarations. Permission references confer no processing/export grant. No detector, region identity, biometric comparison or model is part of import.

ZIPs are limited to 1,000,000,000 compressed bytes, 8,589,934,592 declared expanded bytes and 100,000 entries including directories and unsupported files. Static JPEG/PNG/WebP images are limited to 67,108,864 bytes and 64,000,000 pixels. Full pixels are decoded and discarded; originals remain unchanged. Unsafe/colliding paths, special/link entries, nested/encrypted/multipart archives reject the archive. Paths are <=1,024 UTF-8 bytes, <=32 segments, <=255 bytes/segment, with Unicode 17 NFC/full non-Turkic folding/NFC keys. Individual corrupt/unsupported/animated images remain explicit entry outcomes.

The server upgrades existing import and analysis tables on first startup with schema v13.
After upgrading, create a new batch for a ZIP previously rejected with `archive_entry_limit`.
The existing rejected batch keeps its original result. Large archives still share the
same storage quotas. Import has no overall time limit.

Import requires Linux cgroup v2, a working user systemd manager and bubblewrap with namespaces. Verify `GET /api/v1/import-capacity`; missing controls/runtime bundles produce worker_isolation_unavailable, with no unconfined fallback. Metadata/intake/reports remain available. The service checks actual resource files, namespaces, cleared environment, read-only runtime/input, absent credentials/database and no network before processing. Workers return bounded 16,384-byte control and 65,536-byte data frames (one additional bounded producer prefetch).

| Worker/resource | Limit |
| --- | --- |
| Archive/probe memory | 268,435,456 bytes hard cgroup limit |
| Decoder memory | 2,147,483,648 bytes hard cgroup limit |
| Swap / CPU / tasks | 0 bytes / one CPU equivalent per worker / 32 |
| Writable private tmpfs | 67,108,864 bytes |
| ZIP prefix, ZIP extraction and image decode | 30 seconds each per entry |
| Imports | One active, four queued; images decoded sequentially |

`STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES` defaults to 85,899,345,920 (80 GiB), minimum 67,108,864. It includes full candidate reservations and unpublished objects, with separate intake accounting and 1,073,741,824 bytes free-space headroom. `STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY` optionally selects an absolute trusted bundle directory, default dist/workers. Keep built runtime files and node_modules together. Native decode imports occur only in image workers. Build fingerprints cover importer/protocol, worker bundles, source/lock/Unicode and Node/native versions.

Private candidates use generated IDs under media/jobs; final objects use SHA-256 under media/objects. The Node owner alone writes SQLite/publishes originals. Verified deduplication shares bytes within one studio while preserving each photographer/submission/reference context. Durable publication/read pins prevent deletion during reuse. Unknown/corrupt storage stops admission instead of being replaced. These volumes require one exclusive operator and a filesystem supporting durable fsync and same-device rename.

Active/queued/interrupted jobs lease their ZIP; upload DELETE returns 409 archive_in_use. Cancel the import before deleting its ZIP. Clean imports retire ZIPs after 172,800,000 ms (48 hours). Results with issues start this window only after acknowledgement of the current complete report; replay cannot extend it. Sweeps run every 60 seconds. Failed/interrupted imports retain ZIPs until explicit cleanup. Successful retirement releases the ZIP charge and yields upload state retired (HEAD/PATCH 410), preserving originals/reports.

Original retention is manual until explicit contribution withdrawal. Withdrawal immediately revokes visibility/review eligibility and prevents later uploads, then stops workers and removes that contribution's ZIP/candidates/unshared objects. It hides sensitive payloads immediately and redacts filenames/claims/settings/review action payloads after cleanup; minimal IDs/counts/times/request digests remain. Other live contributions retain their bytes and independent provenance. cleanupPending remains true and charges remain until required durable cleanup succeeds. Restart stops known stale units before releasing leases or cleaning files.

Runtime pins: yauzl 3.4.0 (MIT), csv-parse 7.0.3 (MIT), Sharp 0.35.5 (Apache-2.0), @types/yauzl 3.4.0 (MIT, development). The installed Linux libvips bundle @img/sharp-libvips-linux-x64 1.3.4 is LGPL-3.0-or-later, libvips 8.18.7; codec components carry their own notices. Preserve package licenses and the native bundle's notices when distributing it. dist/workers/runtime.json records all native component versions. Vendored CaseFolding.txt uses Unicode License V3 with SHA-256 `ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183`. Node Unicode 17.0 is required by the pinned policy.

Local entries and standard 32/64-bit data descriptors must account for the complete span from byte zero to the directory; central records must account for its exact count/span through ZIP/ZIP64 end records. Self-extracting prefixes, unexplained padding and unrecognized records/gaps are rejected. Recovery preserves durable execution checkpoints when workers were already confirmed stopped. First stop confirmation commits elapsed accounting atomically; potentially surviving workers conservatively consume time up to their enforced remaining budget. Repeated stop confirmation cannot consume later downtime.

## Analysis runtime

Milestone 4 uses a dedicated CPython 3.12.16 CPU environment with MediaPipe 0.10.35, opencv-contrib-python 4.12.0.88 and NumPy 2.2.6. Model URLs, sizes and SHA-256 values are in `runtime/models.lock.json`. Runtime inventory verifies installed files, native shared libraries, symlink targets and model roles. Processing never downloads assets at startup.

Explicit provisioning uses `npm run runtime:analysis:provision -- --directory /absolute/private/runtime`; verification after building uses `npm run runtime:analysis:verify -- --directory /absolute/private/runtime`. Initial maintainer setup may use `--resolve-lock` to generate a complete transitive wheel hash lock with the exact Python before installation; copy the resulting `requirements.lock` to `runtime/requirements.lock` before completing the runtime task. Subsequent installations use that committed lock. A ready runtime is immutable; incomplete setup has no published manifest and cannot enable model processing.

Building Python requires a C toolchain and development headers for zlib, OpenSSL, libffi, bzip2 and xz. Provisioning reports missing headers and does not install system packages. An explicitly selected `--private-build-deps` fallback uses the thirteen hash-pinned Ubuntu 26.04 dev/runtime archives in `runtime/build-deps.lock.json` inside the private runtime, including the OpenCV loader libraries; it is specific to that packaging host. The native prefix must be mounted at its configured absolute path, with the manifest's verified `nativeLibraryPaths` as its loader search path. The private-build prefix must use letters, numbers, `/`, `.`, `_` and `-`. `--log` retains setup diagnostics privately and prints short stage progress. Actual contained inference and fixture resource measurements passed; representative studio quality remains pending. The default host Python 3.14 is not a substitute. See the [packaging inventory and setup](runtime/README.md), [evaluation addendum](docs/proposals/2026-11-06-studio-detection-evaluation-addendum.md) and [acceptance record](docs/manual-testing/2026-11-01-studio-detection-review.md).

After provisioning, run `npm run build`, `npm run runtime:analysis:stage`, then `npm run runtime:analysis:verify`. The stager adds an immutable worker source version to the inventory. Keep the configured absolute runtime prefix, Node binary, dependency directory and built worker bundles together. Processing checks hashes, native versions and actual Linux controls; it has no download or unconfined fallback. `GET /api/v1/analysis/capacity` reports separate prepare/face/person/segment/render capabilities. Startup and simultaneous admissions share one containment probe. A missing runtime leaves metadata/intake available and explicitly denies unavailable analysis stages.

Before changing the shared launcher, Node/dependency lock or runtime, finish or cancel interrupted imports and analysis jobs, or retain their exact recorded runtime for resumption. An old job with a different fingerprint remains `analysis_version_mismatch` (or the import equivalent). Never rewrite its fingerprint or reset its retry/budget checkpoints. New explicit work records the new fingerprint. Host library drift also fails inventory verification; the narrowly scoped private PCRE migration is documented in the packaging inventory.

## Private visual review

Open `/review/` on the service's numeric loopback address (or a host listed in `STUDIO_MEDIA_ALLOWED_HOSTS`) and enter the studio operator Bearer credential. The public shell has no image or operator data. The credential lives in React memory; API and media requests send it in headers, images use authenticated Blob URLs, and logout/selection changes revoke those URLs. Reload requires login. Scripts, styles and fonts are local, with a restrictive CSP; credentials never belong in URLs, cookies or browser storage. Supplied cross-origin requests and unexpected Host/port values are rejected. This is one trusted operator role, not a photographer-facing account system.

Review opens on **Ready for review**. The left rail lists pending images with a prepared preview or thumbnail. Search matches filenames across the authorized collection. Choose **All images** to include unprepared photographs, or **Needs attention** to inspect incomplete or failed results. A photograph with incomplete proposals and a usable preview can be reviewed manually. The prepared count covers the selected scope across all pages and ignores the filename and status filters.

Select a row to fit the photograph in the viewer. Use **Preview zoom** and scroll within the image to inspect details. **Save and next** advances after the server acknowledges the save. Use the ordinary save button to stay on the image. To resume an eligible paused run, open the batch's **Review available images** link and choose **Resume**. For other interruptions use **Manage batch**.

Existing authorizations can be loaded after login using the submission-scoped, paginated `GET /api/v1/analysis/grants?submissionId=...&after=0&limit=100`. The UI shows the selected grant's submission, evidence, current revision and per-purpose entry counts; revocation applies to the explicitly selected purposes across that grant's scope. Changing the image/submission cannot silently retarget a retained receipt. Authorize contributed entry IDs explicitly using `POST /api/v1/analysis/grants` with submission, entries, purposes, evidence reference, material kind and optional expiry. Import declarations do not grant analysis. Review filters span eligible contributions in this studio, including separate photographer credits for shared source bytes.

| Granted purpose | Available processing and review |
| --- | --- |
| `crop_review` | Normalization, face geometry, manual crop correction, accepted crop previews and explicit per-crop registered profile references |
| `exclusion_review` | Normalization, face/person geometry, segmentation, exclusion/restoration edits and masks; no crop labels/library |
| Both | Shared computation with independently authorized media references and review branches |
| Neither | Minimal status/audit metadata; no image previews or sensitive review payloads |

Start `POST /api/v1/submissions/:id/analysis` with `entryIds`, `purposes` and `mode` (`automatic` or `manual`). For a single photograph use Batches → Manage access and individual images. Choose a purpose and an authorized image before starting analysis. Crop correction supports dragging on the upright preview at 100/150/200% zoom, scrolling and keyboard/numeric fields. Mask tools offer rectangles, polygons, round brushes, restore and undo, plus numeric rectangles. A stroke/polygon has at most128 points; start another when its visible limit message appears. Saved crop labels are assigned explicitly and are never inherited from image declarations. Separately authorized grouping can project current identities under an approved matching policy; it does not overwrite saved crop labels. Saved edits retain their original basis after reprocessing. Adopting newer proposals is a separate explicit action.

Review saves are append-only expected-revision operations with UUID keys. A stale save preserves local edits and reports a conflict; **Discard local edits** reloads the latest saved revision. Background reprocessing and transient refresh failures preserve the complete dirty workspace basis. Actual authorization denial/logout clears private state. A crop save spanning multiple bounded requests retains its bodies, keys and acknowledged revisions across retries, including a lost response; finish retrying or explicitly discard before changing that pending draft. Brush chunks retry the same key after a lost response. The live mask editor applies the current ordered operations to its immutable automatic/empty base, so undo/restore changes the draft; the last saved effective mask is shown separately for comparison. **Saved review** and **ready render** are separate states: a full queue or render failure does not discard geometry. Use **Render saved review** after capacity is available. An exclusion review marked reviewed also requires full-image acknowledgement, and its effective mask is ready only after the matching PNG publishes. Incomplete models remain manually editable and require review. A complete, reason-free zero-face result advances automatically; a reviewer can still add a missed face. Active jobs refresh until a terminal outcome and show persisted reason codes/per-entry outcomes; job API outcomes are paginated at up to100 entries per request (`after` is the last ordinal).

Revocation/expiry immediately denies the affected purpose before asynchronous cleanup. A new grant gets a new generation and cannot revive old URLs or review keys. Other active purposes and shared-byte photographer contributions retain their own uses. `POST /api/v1/submissions/:id/media-withdrawals` ends the contribution's access, stops streams/workers and removes its files when no other live use remains. Cleanup failure keeps quota charges and a retryable durable intent. Retained originals remain until explicit withdrawal; acknowledgement retires the source ZIP separately and does not prevent analysis or later manual render. Original download, scene comparison and artwork/export remain outside this implementation. Local face grouping is optional and separately authorized, as described below.

Analysis, recognition and renders share a configurable pool of image workers plus four queued jobs; import has its own lane. `STUDIO_MEDIA_ANALYSIS_CONCURRENCY` accepts 1–8 and defaults to one for direct startup, four in Compose. Renders and recognition take the next available slot before detection. Different jobs cannot process the same image concurrently. Studio status shows occupied image slots. Automatic processing has120 seconds per image across stages/retries/continuations, with at most two automatic transient retries per entry/fingerprint, and one hour of aggregate charged worker time per batch, excluding queue/offline time. Overlapping workers each consume that allowance; four slots can reach it in less than one hour of wall time. Allocations reserve remaining time before a stage starts so parallel workers cannot overspend it. Explicit continuation selects unfinished eligible entries into a new batch and preserves image/retry checkpoints. A job can be continued once: a repeat call with a new `Idempotency-Key` returns 409 `analysis_already_continued`, while a replay with the original key returns the same child. Manual rendering has separate bounded stages. Workers use2 GiB RAM, no swap, one CPU,32 tasks and64 MiB tmpfs with no network, GPU, database or credential access. Normalization is bounded to1280-edge RGB,1600-edge previews,320-edge thumbnails and512-edge crops, without upscaling. Worker output is also limited to1024 control frames and1 MiB of cumulative parsed control JSON per stage; empty/padded region batches are rejected before retention. Derived storage defaults to20 GiB with64 MiB per-image staging reservations and shared-disk free-space headroom. See the design for exact output/region/raster limits.

## Face grouping and archive continuation

Face grouping requires its own recorded permission evidence. Existing crop or exclusion grants do not authorize it. Automatic matching is off until a representative validation dataset passes measured gates and an operator approves its policy.

1. Build a separate evaluation image with `STUDIO_MEDIA_RECOGNITION_EVALUATION=1 docker compose build` to include the pinned optional recognition candidate. Keep the existing deployment/runtime available until interrupted work has been handled. The default build omits this optional asset.
2. After deploying the chosen build, open **Face groups → Archive recognition → Process analyzed images**. The server extracts eligible faces from existing analyzed images, skips no-face images and saved outcomes, and follows later analysis/crop corrections while enabled. Closing the browser does not stop it. **Stop recognition pass** waits for work to stop.
3. Review likenesses and representative **Compare faces** examples. In **Automatic matching settings**, import a validation dataset using the manifest format accepted by `scripts/evaluate-grouping.mjs`. The server recomputes measurements from its current authorized embeddings; recording a dataset creates an inactive policy. Import is bounded to 2 MiB and 25,000 query/reference comparisons.
4. After reviewing the measured examples, provide fresh validation evidence and enable the passing policy. Persistent matching jobs follow new extracted faces, group labels and corrections. High-quality unmatched faces can seed provisional anonymous groups; automatic members must match the original seed directly. Naming requires review of a reference. Split boundaries remain effective during later matching.
5. For an older interrupted detection job, use **Continue remaining with current build** only after its runtime mismatch is shown and migration is intended. This creates a child containing unfinished detection work while preserving completed images and saved reviews.

Real archive accuracy, representative thresholds and copied-archive rollout validation remain pending. The [online recognition record](docs/manual-testing/2026-12-28-online-recognition.md) distinguishes synthetic native checks from those pending checks. `node scripts/check-recognition.mjs` requires the contained Linux runtime and optional model; it creates and removes its own synthetic test workspace.

## Batches and Status pages

The same `/review/` app is the studio's setup wizard: after login it opens **Batches**, with **Review** (the workspace above) and **Status** in the top bar. Every step that used to need curl is a button. The page lives in the address hash (`#/batches`, `#/batches/<submissionId>`, `#/review?submission=<id>`, `#/status`), which never carries the credential. Enter the operator secret again after every reload: it is kept only in the page's memory.

A batch is one ZIP of at most 1,000,000,000 bytes (1 GB) and 100,000 entries including folders and non-images for one photographer and one project. **+ New batch** walks through five steps on one page; finished steps fold into a summary line and later ones stay greyed:

1. **Who and what**: choose the photographer and project, or create either inline with **+ New**; choose the ZIP. The batch name defaults to the file name.
2. **Upload**: registers the batch and sends the ZIP in 4 MiB pieces. Progress is what the studio has stored, so a lost connection never skips a piece. **Pause** stops after the current piece; **Cancel** asks first and deletes what was sent. Only one batch can upload at a time; the page names the one that is and links to it.
3. **Import**: one option, "This ZIP includes a manifest.csv" (off by default). The page shows imported, rejected and ignored counts and lists skipped files with plain reasons. An import with issues needs **Acknowledge**, which starts the 48-hour countdown for deleting the uploaded ZIP; imported photos stay.
4. **Authorize**: "Face crops (for grouping by model)" and "People masked out (for grouping by location)", both on by default, and a **Permission record** saying where the models' permission is kept. The grant covers every image in the batch.
5. **Analyse**: automatic analysis of every image, with progress, **Cancel analysis**, and **Open in review** when done.

The Batches list shows each batch's next action:

| Where the batch is | Next action |
| --- | --- |
| Registered, nothing uploaded | Upload ZIP |
| Partly uploaded or paused | Resume upload |
| Verifying the upload | (wait) |
| Upload failed, rejected, cancelled or expired; import rejected or cancelled | Shows the reason, then "Start a new batch with this ZIP" |
| Uploaded, not imported | Import |
| Importing or temporarily interrupted | View progress or **Retry import** |
| Imported with issues, not acknowledged | Review issues |
| Imported, not authorized | Authorize & analyse |
| Analysing | View progress |
| Stopped after its one-hour budget with images left | Continue analysis |
| Stopped for another reason | Shows the reason, then Retry |
| Analysed | Open in review |

**Resuming an upload.** Closing or reloading the page loses the chosen file. Open the batch and choose the same ZIP again: a file of a different size is refused before anything is sent, and in the same page session a different name or modified time asks first. The studio checks the bytes themselves only at import. Leaving the batch page pauses its upload after the current piece; coming back offers **Resume upload**.

**Following a large import.** Open the batch to see entries discovered while the
ZIP is scanned, then entries checked out of the total, including validated,
skipped and rejected counts. The page refreshes every three seconds while
visible. Closing the tab leaves the import running. If reading or decoding an
entry times out, Studio rejects that entry and moves on. Studio renews the
isolated ZIP reader between entries and verifies its inventory again.

**Import phases.** After upload, Studio calculates a checksum for the ZIP.
When import starts, Studio checks that the saved ZIP still matches that
checksum, then scans file names, paths and sizes. It alternates between
reading entries and validating files. For each supported image, Studio checks
that its format matches the extension, checks the dimensions and decodes the
whole image to catch damage. Face and person detection happen later in
**Analyse**. Once all entries are checked, Studio saves the originals in its
private library and finishes the report. Open **What do the counts mean?**
under the progress bar for examples of skipped and rejected entries.

**Resuming an import.** If a previous release stopped at the one-hour limit,
select **Retry import** on the same batch. Studio verifies the ZIP and reuses
validated files. Keep the recorded worker runtime available during the upgrade.
A different importer fingerprint prevents resumption.

**Automatic continuation.** An analysis run has one hour of processing time. While a batch's page is open, a run that stops with images left (`analysis_budget_exhausted`) is continued automatically a few seconds later (within about 30 seconds while the tab is in the background), and the page shows "Continuing automatically · run N" with a **Stop** control for the rest of that page session. A run that finished no images is not continued by itself; the page explains why and offers **Continue analysis**. If the studio refuses a continuation (for example, too many runs are already waiting), the page says why and offers **Continue analysis** instead of retrying on its own. Nothing continues while the page is closed. Progress counts the whole batch across runs, and **Show image outcomes** lists, by file name, every image that failed, was skipped or finished incomplete, with the reasons. A run can be continued only once, so two open tabs never start two runs for the same images.

**Status** shows server health, free upload space, import workers and each analysis stage (prepare, face, person, segment, render) in plain words with a next step, refreshed every 15 seconds. The top-bar badge reads "Status ● ready", or turns amber with "needs attention" when any of them is unavailable. On Ubuntu 23.10 and later, "The import sandbox can't start on this host" points to [Linux hosts that restrict user namespaces](#linux-hosts-that-restrict-user-namespaces-ubuntu-2310-and-later).

## Verification and remaining milestones

```sh
npm test
npm run test:ui
npm run typecheck
npm run typecheck:ui
npm run typecheck:browser
python3 -m unittest discover -s python/tests
node scripts/check-compose-config.mjs
npm run lint
npm run build
npm run test:worker
npm run test:analysis:worker
npm run test:browser          # or, on a Linux Docker host: scripts/check-browser-in-docker.sh
node scripts/check-analysis.mjs
node scripts/check-review-collection-storage.mjs # requires local studio-media:local image
node scripts/check-import.mjs
node scripts/check-intake.mjs
```

Tests use isolated temporary directories and loopback ports, including child-process restarts and a killed owner. Test environments must permit local socket binding. The collection-storage check builds the current review query and runs a synthetic 20,000-photo archive in a disposable container with the deployment’s 16 MiB `/var/tmp` and 64 MiB `/tmp` limits. It checks counts and cursor paging without accessing the Compose deployment or its data. Set `STUDIO_MEDIA_TEST_IMAGE` to use another compatible local studio image.

The explicit acceptance command streams a synthetic **1,000,000,000-byte ZIP**, kills a process mid-chunk, resumes after restart, checks the declared SHA-256, verifies retained quotas/no downloads, and cancels the archive. It needs space for that temporary archive plus the 1 GiB headroom; it cleans up its own workspace and children. Reported time and Linux `/proc` peak RSS are local observations, not delivery guarantees. The transport dependency is pinned `@tus/server` 2.4.6 (MIT).

For browser tests install the pinned Playwright Chromium with `npx playwright install chromium` during explicit setup; never at service startup. The browser fixture runs the service natively, so its workers need the same cgroup v2, user systemd manager and bubblewrap as import. On a Linux Docker host, `scripts/check-browser-in-docker.sh` provides them: it builds `docker/browser-test/Dockerfile` (the studio image plus Chromium), runs a copy of this checkout in a privileged container like Compose's, adds the checkout's analysis workers to the image's runtime (`STUDIO_BROWSER_ANALYSIS_RUNTIME_DIRECTORY` points the fixture at it), and removes the container afterwards. Tests use the licensed NASA fixture and synthetic images, isolated operator imports/grants and disposable deployments. Automatic traces/video are disabled to avoid retaining credentials or private media. The accepted fixture screenshot is explicit. The process harness parks the unchanged built API with an external preload at derivative staging, physical promotion, final references and review/render handoff, then kills/restarts it. It also checks a full queue, a real vision-worker failure, ZIP retirement and zero final charges/files/live units.

The [intake acceptance record](docs/manual-testing/2026-10-30-studio-media-intake.md), [import record](docs/manual-testing/2026-10-31-studio-media-import.md) and [detection record](docs/manual-testing/2026-11-01-studio-detection-review.md) distinguish actual evidence from pending work. Representative studio evaluation, participant-purpose operating processes, user roles, background comparisons, mosaic output, scheduled original expiry and backup/restore acceptance remain pending. The optional collection-grouping branch remains a documented architectural boundary with no matching implementation. General studio intake remains gated by the roadmap's operating acceptance.


The final independent review's two deferred Minor items are documented in the [acceptance record](docs/manual-testing/2026-11-01-studio-detection-review.md): the API `profileRef` filter currently means accepted crop labels rather than image-level declared profiles, and independent overlay toggles/immediate crop-draft preview/crop undo are not yet present. The optional identity-grouping boundary remains separate.
# Docker development deployment

If your studio was originally deployed from Chat Bridge, [check the existing Compose project and volume](docs/migration.md) before starting a container. The instructions below set up a new studio.

The Docker route packages the Node service, locked CPython/model runtime, systemd user manager and bubblewrap into a `linux/amd64` image. It runs on Linux amd64 and on Apple Silicon through Docker Desktop's amd64 emulation. The Mac route needs no host-installed Node or Python. Emulation can make the initial build slow, especially while CPython and native components compile.

This is a private local development setup, not a production deployment recipe. Compose runs a privileged container with access to the Docker Linux VM's cgroup v2 filesystem so the existing nested systemd worker checks can run. The browser port is published only on host loopback; do not expose this Compose project to a network or add a public proxy. The app is attached to a normal Docker bridge because Docker's internal-only networks discard published host ports. Docker therefore permits container outbound connections at the network layer. The service has no runtime dependency on outbound services, and analysis workers still run with bubblewrap network isolation; this setup does not enforce service-wide egress denial.

From this directory:

```sh
cp .env.example .env
```

Edit `.env` and set `STUDIO_MEDIA_STUDIO_ID` to a UUID and `STUDIO_MEDIA_ADMIN_SECRET` to a fresh 32-byte-or-longer ASCII secret. `STUDIO_MEDIA_DATA_DIRECTORY` is fixed inside the container by Compose. Keep `.env` private; it is excluded from the Docker build context. The default four-slot container has an 8 CPU, 16 GiB RAM and 512-task limit. Docker Desktop must have enough memory and CPUs available to its Linux VM for those limits. On smaller hosts, set `STUDIO_MEDIA_ANALYSIS_CONCURRENCY=1`, `STUDIO_MEDIA_CONTAINER_CPUS=4`, `STUDIO_MEDIA_CONTAINER_MEMORY=8g` and `STUDIO_MEDIA_CONTAINER_TASKS=256`. The container target is `linux/amd64`.

The pool uses CPU inference. Each native stage retains its own one-CPU, 2 GiB, no-swap, 32-task limit. For eight image slots, provide headroom for the API and the separate import lane as well as up to 16 GiB of worker memory; for example, set the container limits to 12 CPUs, 24 GiB and 768 tasks. Increasing the image limit alone does not increase container limits. These values are configurable ceilings, not memory reservations or guaranteed speedups.

For a disposable native comparison, run `node scripts/check-analysis-concurrency.mjs` after building, on a host/container with a verified analysis runtime and the normal worker controls. It creates its own synthetic workspaces, compares one and four slots and verifies worker stop and cleanup. See the [measured CPU comparison](docs/manual-testing/2026-12-28-analysis-concurrency.md); real archive throughput remains an operator check.

The [GPU feasibility assessment](docs/manual-testing/2026-12-28-gpu-feasibility.md) records warm/cold RTX 2080 Ti measurements, pinned-model compatibility failures and the Docker environment forwarding fix. The managed service must receive `STUDIO_MEDIA_ANALYSIS_CONCURRENCY` through the container entrypoint; check Studio status after rebuilding to confirm four slots are configured.

The [deployment review](docs/manual-testing/2026-12-28-four-worker-deployment-review.md) confirms four active slots after rollout. The [proposed GPU investigation](docs/superpowers/plans/2026-12-28-gpu-investigation.md) separates reproducible profiling, exact-output CPU mask controls, GPU compatibility and lifecycle experiments from any later production implementation.

Upgrading adds persisted image leases and adopts any legacy active attempt before normal stop/recovery. Keep the recorded runtime available for interrupted jobs. A build with a changed runtime fingerprint requires **Restart remaining with current runtime** for unfinished analysis; it preserves completed images and saved reviews. Changing only the concurrency setting does not reset budgets or retry allowances. Recreate the existing Compose service using its existing project and data volume; do not remove the volume.

### Linux hosts that restrict user namespaces (Ubuntu 23.10 and later)

Check the host with `sysctl kernel.apparmor_restrict_unprivileged_userns`. When it prints `1`, the default on Ubuntu 23.10 and later, the worker sandbox cannot start inside the container. `GET /api/v1/import-capacity` then reports `worker_isolation_unavailable` and `GET /api/v1/analysis/capacity` reports `analysis_isolation_unavailable` for every stage. Metadata and uploads still work, but imports and analysis do not. The kernel log shows `apparmor="DENIED" ... profile="unprivileged_userns" ... capname="sys_admin"` for `bwrap`.

Load the container's AppArmor profile once on the host, then make Compose use it. From this directory:

```sh
sudo install -m 0644 docker/apparmor/studio-media-container /etc/apparmor.d/
sudo apparmor_parser -r /etc/apparmor.d/studio-media-container
echo 'COMPOSE_FILE=compose.yml:compose.apparmor.yml' >> .env
docker compose up -d
```

The profile is unconfined, like the privileged container's default, and only adds permission to create user namespaces. It does not lift the restriction for anything else on the host. Profiles in `/etc/apparmor.d` load again at boot. Add the `COMPOSE_FILE` line only where the profile is loaded: without it, Docker refuses to start the container with `unable to apply apparmor profile`. Hosts where that setting is `0` or absent need neither step.

```sh
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 studio-media
curl --fail http://127.0.0.1:8792/healthz
```

Open `http://127.0.0.1:8792/review/` in the same Mac or Linux machine. Keep `STUDIO_MEDIA_HOST_PORT` at `8792`: the Host/Origin check compares the port in the browser's address with the service's own port, so publishing on another host port makes every request fail with 403 `invalid_origin`. If 8792 is taken on the host, free it. Container mode overrides the service bind to `0.0.0.0` internally; Compose binds the host side to `127.0.0.1` and the HTTP Host/Origin checks still accept loopback only.

### Reaching the studio from your LAN

By default the studio answers only on the Docker host itself. To open it from other machines on your network, set two values in `.env` and run `docker compose up -d`:

```sh
STUDIO_MEDIA_HOST_ADDR=192.168.0.55             # the Docker host's LAN address, not only 127.0.0.1
STUDIO_MEDIA_ALLOWED_HOSTS=bananas.trailoff.net # the names or IPs you type in the browser, comma-separated
```

Prefer the host's own LAN address over `0.0.0.0`: `0.0.0.0` publishes the port on every interface, including VPN and public ones, and Docker's published ports are not filtered by `ufw` (see Docker's "Packet filtering and firewalls" documentation). Give the host a fixed LAN address (a DHCP reservation), or Compose can't publish once the address changes. `STUDIO_MEDIA_ALLOWED_HOSTS` takes up to 16 host names or IP addresses, without ports or wildcards; case and a trailing dot don't matter. The server still refuses any request whose `Host` or `Origin` names another host, so other websites can't drive it through your browser. Keep `STUDIO_MEDIA_HOST_PORT` at `8792` for LAN use: the check also compares the port in the browser's address with the service's own port.

This is plain HTTP. The operator secret crosses your network unencrypted in every request, so use LAN access only on a network you trust.

Check it from another machine; the first should print `200`, the second `403`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: bananas.trailoff.net:8792' http://bananas.trailoff.net:8792/healthz
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: unlisted.example:8792' http://bananas.trailoff.net:8792/healthz
```

Stopping and starting the service keeps studio data in the named `studio-data` volume:

```sh
docker compose down
docker compose up -d
docker compose ps
```

To back up a stopped or running studio volume to the current directory, substitute the actual volume name from `docker volume ls` (Compose normally prefixes it with the project directory name):

```sh
docker run --rm --entrypoint /bin/tar \
  --mount source=media-studio_studio-data,target=/data,readonly \
  --mount type=bind,source="$PWD",target=/backup \
  studio-media:local -czf /backup/studio-media-backup.tar.gz -C /data .
```

To intentionally delete all data for this Compose project, run `docker compose down --volumes`. This permanently removes its named volume. Do not use that command for an ordinary stop or restart.

The Linux amd64 runtime probe is part of the setup checks. The required Docker Desktop Apple Silicon run remains pending; until that passes, Mac support is a target rather than a verified claim. See the [Docker acceptance record](docs/manual-testing/2026-11-07-studio-media-docker.md) for exact results and remaining checks.
