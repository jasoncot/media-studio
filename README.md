# Studio media intake

A separate operator service for registering projects, photographer credits, and studio submissions, then receiving their bytes through resumable uploads. Each deployment owns one studio UUID and its own SQLite data directory. It does not read Chat Bridge captures or the profile catalog.

This implements milestones 1–2 of the [studio media roadmap](../docs/superpowers/plans/2026-10-30-studio-media-roadmap.md). Registration starts at `awaiting_upload`. A completed transfer reaches `bytes_verified` after stored length and SHA-256 checks; this says nothing about ZIP contents, image safety, or permissions. Archive validation/extraction is milestone 3. This service remains an internal loopback pilot; general studio intake requires the roadmap's operational acceptance.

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

Only one upload can be allocating/uploading/verifying at a time. Pausing retains that slot; another allocation returns 409 `studio_upload_active`. Simultaneous mutations return 409 `upload_busy`. After a lost response or disconnect, use HEAD rather than assuming whether the last chunk committed. A stale offset returns 409 without appending bytes. Each PATCH has a 30-second idle and 120-second total deadline; headers have a 10-second deadline.

The final 204 confirms durable bytes; verification can still be running. Poll the JSON status until it reaches `bytes_verified`, `rejected`, or `failed`. The status contains committedBytes, actualSha256, failureCode, expiresAt, and a relative upload path. A declared checksum mismatch produces `rejected` / `sha256_mismatch`. Without a declared checksum, actualSha256 identifies the stored bytes; it does not prove they equal the contributor's original file. Submission reads and registration replay show the current upload state.

Incomplete uploads expire seven days **from allocation**, with sweeps at startup, before admission, and every minute. Expired resources cannot resume while awaiting cleanup. Cancelled/expired HEAD/PATCH returns 410. Cancellation or expiry commits a deletion intent before unlinking; the reservation is released only after the deletion and directory fsync. Failed deletion remains `deleting` and is retried. Verified, rejected, and failed uploads retain their reservation until explicit cancellation; verified ZIP retention after a later import belongs to milestone 3.

Allocation retry always returns the same resource, including a terminal tombstone. To start again after cancellation, expiry, rejection, or failure, register a new submission with a new registration key. Reducing the configured quota below existing reservations stops startup. For a failed byte file, preserve the status/failure record for investigation before cancelling; startup with unsafe or unknown entries requires operator inspection of the private directory.

Stop with SIGINT or SIGTERM. Shutdown rejects new work, aborts incomplete bodies, drains HTTP, stops intake/verification, and closes/checkpoints SQLite before releasing ownership. Committed metadata and acknowledged offsets survive restart; interrupted verification is scheduled from durable state. Do not delete an ownership file to bypass a running process.

## Verification and remaining milestones

```sh
npm test
npm run typecheck
npm run lint
npm run build
node scripts/check-intake.mjs
```

Tests use isolated temporary directories and loopback ports, including child-process restarts and a killed owner. Test environments must permit local socket binding.

The explicit acceptance command streams a synthetic **1,000,000,000-byte ZIP**, kills a process mid-chunk, resumes after restart, checks the declared SHA-256, verifies retained quotas/no downloads, and cancels the archive. It needs space for that temporary archive plus the 1 GiB headroom; it cleans up its own workspace and children. Reported time and Linux `/proc` peak RSS are local observations, not delivery guarantees. The transport dependency is pinned `@tus/server` 2.4.6 (MIT).

The [intake acceptance record](../docs/manual-testing/2026-10-30-studio-media-intake.md) and [foundation record](../docs/manual-testing/2026-10-30-studio-media-foundation.md) distinguish performed checks from pending work. ZIP inspection/extraction, original-image import, manifest/profile/baseline assignment, participant permissions, user roles, browser intake, face/person detection, background comparisons, mosaic output, and backup/restore operation remain later milestones. The optional collection-grouping branch remains a documented architectural boundary with no model or implementation here. General studio intake remains pending the roadmap's operating acceptance.
