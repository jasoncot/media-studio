# Studio media registry

A separate operator service for registering projects, photographer credits, and intended studio image submissions. Each deployment owns one studio UUID and its own SQLite data directory. It does not read Chat Bridge captures or the profile catalog.

This is the first milestone in the [studio media roadmap](../docs/superpowers/plans/2026-10-30-studio-media-roadmap.md). It accepts **metadata only**. A registered submission remains `awaiting_upload`; no ZIP bytes have been received or validated. This service is an internal loopback pilot, not the production photographer portal.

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

The default address is `http://127.0.0.1:8792`. The only supported bind hosts are `127.0.0.1` and `::1`. Health routes are public and contain no studio metadata; all metadata routes require `Authorization: Bearer <administrator secret>`. No browser session, cookie authentication, public host binding, or permissive CORS is provided.

The directory contains `db/studio.sqlite` and a separate `db/ownership.sqlite` lifetime lock. The studio ID and initial schema commit together and the identity is checked on subsequent opens, so interrupted initialization can retry without leaving a half-initialized identity. Keep the same UUID when restarting; choose a different directory for another studio. Do not point this service at the catalog volume. Symlinked storage paths and catalog directories are rejected. Only one service may own a data directory; a stopped or killed process releases its operating-system lock.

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

POST bodies must be JSON and at most 16,384 bytes, completed within five seconds. Labels must be nonempty after trimming, contain no C0/DEL controls, and have at most 128 Unicode code points. Unknown fields are rejected, including client-supplied studio IDs, record IDs, state, or source kind.

`declaredBytes` must be an integer from 1 through **1,000,000,000**. An optional `declaredSha256` must be 64 lowercase hexadecimal characters and is **unverified metadata**. Successful registration gives no assurance of image permissions, ZIP validity, or actual uploaded size.

A submission key is scoped to this studio workspace. Repeating a normalized request with its original key returns the original submission and `replayed: true`, including after restart. Different input with that key returns 409 `idempotency_conflict`. Preserve keys in the client if retrying; do not generate a new one for each network attempt. Photographer/project creation does not have this retry contract.

Pagination uses ascending insertion sequence, so equal timestamps do not skip records. `after` must be a non-negative safe integer; `limit` is 1–100 and defaults to 100. An exact full page may have a final empty page. Responses are not cached. Errors use `{ "error": "code" }` without SQL, stack traces, or credentials.

Stop with SIGINT or SIGTERM. Shutdown rejects new work, aborts incomplete bodies, drains HTTP, and closes/checkpoints SQLite before releasing ownership. Existing committed metadata survives restart. Do not delete an ownership file to bypass a running process.

## Verification and remaining milestones

```sh
npm test
npm run typecheck
npm run lint
npm run build
```

Tests use isolated temporary directories and loopback ports, including child-process restarts and a killed owner. Test environments must permit local socket binding.

The [acceptance record](../docs/manual-testing/2026-10-30-studio-media-foundation.md) distinguishes performed checks from pending work. ZIP transfer/extraction, original images, manifest/profile/baseline assignment, participant permissions, user roles, the browser interface, face/person detection, background comparisons, mosaic output, and backup/restore operation remain later milestones. The optional collection-grouping branch remains a documented architectural boundary with no model or implementation here. General studio intake remains pending the roadmap's operating acceptance.
