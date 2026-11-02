# Studio media intake

A separate operator service for registering projects, photographer credits, and studio submissions, then receiving their bytes through resumable uploads. Each deployment owns one studio UUID and its own SQLite data directory. It does not read Chat Bridge captures or the profile catalog.

This implements milestones 1–3 of the [studio media roadmap](../docs/superpowers/plans/2026-10-30-studio-media-roadmap.md). Registration starts at `awaiting_upload`. A completed transfer reaches `bytes_verified` after stored length and SHA-256 checks; this says nothing about ZIP contents, image safety, or permissions. A separate import validates ZIP contents and retains supported originals with explicit reports and review metadata. This service remains an internal loopback pilot; general studio intake requires the roadmap's operational acceptance.

## Requirements and setup

Use Node `>=24.18.0 <25`. From `studio-media-server/`:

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

The default address is `http://127.0.0.1:8792`. The only supported bind hosts are `127.0.0.1` and `::1`. Health routes are public and contain no studio metadata; every other route requires `Authorization: Bearer <administrator secret>`, including tus HEAD/OPTIONS/PATCH. No browser session, cookie authentication, public host binding, or permissive CORS is provided.

`STUDIO_MEDIA_INTAKE_QUOTA_BYTES` defaults to **10,737,418,240 bytes (10 GiB)** and must be a decimal safe integer >=1,000,000,000. It bounds reserved archive bytes, including completed archives waiting for import. Admission reserves the full declaration and separately checks filesystem free space, leaving **1,073,741,824 bytes (1 GiB)** of headroom. Writes also check headroom and handle storage errors. These checks do not reserve physical filesystem blocks against other applications.

The directory contains `db/studio.sqlite` and a separate `db/ownership.sqlite` lifetime lock. The studio ID and initial schema commit together and the identity is checked on subsequent opens, so interrupted initialization can retry without leaving a half-initialized identity. Keep the same UUID when restarting; choose a different directory for another studio. Do not point this service at the catalog volume. Symlinked storage paths and catalog directories are rejected. Only one service may own a data directory; a stopped or killed process releases its operating-system lock.

Private files live at `intake/<server-uuid>.bin` (directory 0700, files 0600), outside any public web path. Contributor labels never become storage paths. Startup rejects unknown entries, symlinks, non-regular files, and unsafe permissions. Directory fsync must work. The SQLite journal is authoritative for offsets: bytes are fsynced before their offset commits, and uncommitted tails are removed on restart. A missing/shorter acknowledged file becomes `failed`; it is never recreated as an empty resumable resource.

Use a private directory controlled exclusively by the operator. This pilot does not protect against a local actor concurrently replacing filesystem paths between validation and open; host-level access controls remain part of the operating boundary.

## Register synthetic metadata

With the service running on its default port, run this from another terminal in `studio-media-server/`. It reads the secret from `.env` without putting the secret in the command text:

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
| `POST /api/v1/imports/:id/retry` | `{}` → same job/checkpoints and remaining budget |
| `POST /api/v1/imports/:id/cancel` | `{}` → 202 `{import}`; stops import, retains source ZIP |
| `POST /api/v1/imports/:id/acknowledgements` | `{expectedReportRevision}` → first acknowledgement/retirement timestamps |
| `POST /api/v1/media/references` | `{kind,ref,name?}`; kind profile/permission/scene; explicit local reference |
| `GET /api/v1/media/references?kind=profile&after=0&limit=100` | `{items,nextAfter}`, creation sequence |
| `PUT /api/v1/import-entries/:id/review` | `{expectedRevision,disposition,profileRefs,permissionRef,assetRole,sceneRef}` |
| `POST /api/v1/submissions/:id/media-withdrawals` | `{}` → 202 `{submissionId,importId,cleanupPending,replayed}` |
| `GET /api/v1/import-capacity` | Worker availability/reason, original budget/charges, active/queued counts |

Settings default to `{manifestPath:'manifest.csv',defaults:{profileRef:null,permissionRef:null},folders:[]}`. Supply JSON double quotes in actual requests. Set manifestPath=null to disable it, or use a canonical archive-relative path. Folder mappings are `{path,profileRef,permissionRef}`, at most 100, longest complete segment prefix first. Repeating normalized settings returns the same job even after ZIP retirement; changed settings conflict. UUID keys share an operation/request namespace. Interrupted jobs can resume explicitly after at most two automatic transient retries; a changed importer fingerprint leaves them interrupted for operator action. No import generations or silent re-import are supported.

`bytes_verified` describes stored upload bytes. Import states separately describe queued/active/waiting/interrupted/completed/completed_with_issues/rejected/cancelled/withdrawn work. Reports distinguish incomplete inventories, zero supported images, rejections, ignored payloads, unresolved declarations and pending reviews. A completed image can still need metadata review. These counts never claim verified unique people.

CSV is strict UTF-8 with optional BOM, <=1,048,576 bytes, <=10,000 data rows and <=4,096 UTF-8 bytes per serialized record excluding its CRLF/LF. Required headers: `path,profile_ref,permission_ref`; optional: `sha256,asset_role,scene_ref`. Baseline rows use asset_role=scene_baseline and may leave profile/permission blank; those blanks do not inherit defaults. Missing references, conflicting rows/folders, hashes and targets remain review conflicts. Source claims stay immutable. Review disposition is accepted/excluded, profileRefs has <=100 distinct declared references, nullable permissionRef/sceneRef, assetRole source/scene_baseline. Revision starts at 0; stale edits conflict, old-key retries return their original revision.

Profiles and baseline roles are image-level declarations. Permission references confer no processing/export grant. No detector, region identity, biometric comparison or model is part of import.

ZIPs are limited to 1,000,000,000 compressed bytes, 8,589,934,592 declared expanded bytes and 10,000 entries including directories and unsupported files. Static JPEG/PNG/WebP images are limited to 67,108,864 bytes and 64,000,000 pixels. Full pixels are decoded and discarded; originals remain unchanged. Unsafe/colliding paths, special/link entries, nested/encrypted/multipart archives reject the archive. Paths are <=1,024 UTF-8 bytes, <=32 segments, <=255 bytes/segment, with Unicode 17 NFC/full non-Turkic folding/NFC keys. Individual corrupt/unsupported/animated images remain explicit entry outcomes.

Import requires Linux cgroup v2, a working user systemd manager and bubblewrap with namespaces. Verify `GET /api/v1/import-capacity`; missing controls/runtime bundles produce worker_isolation_unavailable, with no unconfined fallback. Metadata/intake/reports remain available. The service checks actual resource files, namespaces, cleared environment, read-only runtime/input, absent credentials/database and no network before processing. Workers return bounded 16,384-byte control and 65,536-byte data frames (one additional bounded producer prefetch).

| Worker/resource | Limit |
| --- | --- |
| Archive/probe memory | 268,435,456 bytes hard cgroup limit |
| Decoder memory | 2,147,483,648 bytes hard cgroup limit |
| Swap / CPU / tasks | 0 bytes / one CPU equivalent per worker / 32 |
| Writable private tmpfs | 67,108,864 bytes |
| Decode / execution | 30 seconds per image / 3,600,000 ms per job excluding queue |
| Imports | One active, four queued; images decoded sequentially |

`STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES` defaults to 85,899,345,920 (80 GiB), minimum 67,108,864. It includes full candidate reservations and unpublished objects, with separate intake accounting and 1,073,741,824 bytes free-space headroom. `STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY` optionally selects an absolute trusted bundle directory, default dist/workers. Keep built runtime files and node_modules together. Native decode imports occur only in image workers. Build fingerprints cover importer/protocol, worker bundles, source/lock/Unicode and Node/native versions.

Private candidates use generated IDs under media/jobs; final objects use SHA-256 under media/objects. The Node owner alone writes SQLite/publishes originals. Verified deduplication shares bytes within one studio while preserving each photographer/submission/reference context. Durable publication/read pins prevent deletion during reuse. Unknown/corrupt storage stops admission instead of being replaced. These volumes require one exclusive operator and a filesystem supporting durable fsync and same-device rename.

Active/queued/interrupted jobs lease their ZIP; upload DELETE returns 409 archive_in_use. Cancel the import before deleting its ZIP. Clean imports retire ZIPs after 172,800,000 ms (48 hours). Results with issues start this window only after acknowledgement of the current complete report; replay cannot extend it. Sweeps run every 60 seconds. Failed/interrupted imports retain ZIPs until explicit cleanup. Successful retirement releases the ZIP charge and yields upload state retired (HEAD/PATCH 410), preserving originals/reports.

Original retention is manual until explicit contribution withdrawal. Withdrawal immediately revokes visibility/review eligibility and prevents later uploads, then stops workers and removes that contribution's ZIP/candidates/unshared objects. It hides sensitive payloads immediately and redacts filenames/claims/settings/review action payloads after cleanup; minimal IDs/counts/times/request digests remain. Other live contributions retain their bytes and independent provenance. cleanupPending remains true and charges remain until required durable cleanup succeeds. Restart stops known stale units before releasing leases or cleaning files.

Runtime pins: yauzl 3.4.0 (MIT), csv-parse 7.0.3 (MIT), Sharp 0.35.5 (Apache-2.0), @types/yauzl 3.4.0 (MIT, development). The installed Linux libvips bundle @img/sharp-libvips-linux-x64 1.3.4 is LGPL-3.0-or-later, libvips 8.18.7; codec components carry their own notices. Preserve package licenses and the native bundle's notices when distributing it. dist/workers/runtime.json records all native component versions. Vendored CaseFolding.txt uses Unicode License V3 with SHA-256 `ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183`. Node Unicode 17.0 is required by the pinned policy.

Local entries and standard 32/64-bit data descriptors must account for the complete span from byte zero to the directory; central records must account for its exact count/span through ZIP/ZIP64 end records. Self-extracting prefixes, unexplained padding and unrecognized records/gaps are rejected. Recovery preserves durable execution checkpoints when workers were already confirmed stopped. First stop confirmation commits elapsed accounting atomically; potentially surviving workers conservatively consume time up to their enforced remaining budget. Repeated stop confirmation cannot consume later downtime.

## Analysis runtime work in progress

Milestone 4 uses a dedicated CPython 3.12.16 CPU environment with MediaPipe 0.10.35, opencv-contrib-python 4.12.0.88 and NumPy 2.2.6. Model URLs, sizes and SHA-256 values are in `runtime/models.lock.json`. Runtime inventory verifies installed files, native shared libraries, symlink targets and model roles. Processing never downloads assets at startup.

Explicit provisioning uses `npm run runtime:analysis:provision -- --directory /absolute/private/runtime`; verification after building uses `npm run runtime:analysis:verify -- --directory /absolute/private/runtime`. Initial maintainer setup may use `--resolve-lock` to generate a complete transitive wheel hash lock with the exact Python before installation; copy the resulting `requirements.lock` to `runtime/requirements.lock` before completing the runtime task. Subsequent installations use that committed lock. A ready runtime is immutable; incomplete setup has no published manifest and cannot enable model processing.

Building Python requires a C toolchain and development headers for zlib, OpenSSL, libffi, bzip2 and xz. Provisioning reports missing headers and does not install system packages. An explicitly selected `--private-build-deps` fallback uses the thirteen hash-pinned Ubuntu 26.04 dev/runtime archives in `runtime/build-deps.lock.json` inside the private runtime, including the OpenCV loader libraries; it is specific to that packaging host. The native prefix must be mounted at its configured absolute path, with the manifest's verified `nativeLibraryPaths` as its loader search path. The private-build prefix must use letters, numbers, `/`, `.`, `_` and `-`. `--log` retains setup diagnostics privately and prints short stage progress. The dedicated runtime, nineteen application wheels and four model artifacts have been provisioned and checksum-verified. Actual contained inference, representative quality and resource measurements remain pending. The default host Python 3.14 is not a substitute. Metadata and import service work remains available while analysis capabilities are unavailable.

## Verification and remaining milestones

```sh
npm test
npm run typecheck
npm run lint
npm run build
npm run test:worker
node scripts/check-import.mjs
node scripts/check-intake.mjs
```

Tests use isolated temporary directories and loopback ports, including child-process restarts and a killed owner. Test environments must permit local socket binding.

The explicit acceptance command streams a synthetic **1,000,000,000-byte ZIP**, kills a process mid-chunk, resumes after restart, checks the declared SHA-256, verifies retained quotas/no downloads, and cancels the archive. It needs space for that temporary archive plus the 1 GiB headroom; it cleans up its own workspace and children. Reported time and Linux `/proc` peak RSS are local observations, not delivery guarantees. The transport dependency is pinned `@tus/server` 2.4.6 (MIT).

The [intake acceptance record](../docs/manual-testing/2026-10-30-studio-media-intake.md) and [foundation record](../docs/manual-testing/2026-10-30-studio-media-foundation.md) distinguish performed checks from pending work. Participant-purpose grants, user roles, browser intake, face/person detection, background comparisons, mosaic output, scheduled original expiry, and backup/restore operation remain later milestones. Import and metadata declarations are implemented; see the [import acceptance record](../docs/manual-testing/2026-10-31-studio-media-import.md). The optional collection-grouping branch remains a documented architectural boundary with no model or implementation here. General studio intake remains pending the roadmap's operating acceptance.
