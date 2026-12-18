---
id: BUG-029
category: BUG
risk: high
area: studio-media-server (Docker build)
status: fixed
files:
  - studio-media-server/runtime/build-deps.lock.json
  - studio-media-server/runtime/vision-native.lock.json
  - studio-media-server/src/__tests__/runtimeLocks.test.ts
---

# The studio image stops building once Ubuntu supersedes a pinned native package

## What

`scripts/provision-analysis-runtime.mjs --private-build-deps` downloads 15 pinned `.deb` packages listed
in `runtime/build-deps.lock.json` and `runtime/vision-native.lock.json`, and checks each file's size and
SHA-256. The URLs pointed at the live archive, `https://us.archive.ubuntu.com/ubuntu/pool/…`. When an
update supersedes a pinned update version, that version leaves the live pool and its URL returns 404.

The Dockerfile's build stage copies the sources before provisioning, so any source change reruns the
download. From then on, no studio image can be built.

## Evidence

2026-12-17, rebuilding on bananas after merging US-100: the build failed in provisioning with
`runtime_download_failed:404`.

- From bananas, `libssl-dev` and `libssl3t64` `3.5.5-1ubuntu3.7` returned 404 at `us.archive.ubuntu.com`.
  The other 13 pins returned 200.
- The same two files from `https://snapshot.ubuntu.com/ubuntu/20261107T000000Z/pool/…` returned 200,
  with the byte counts and SHA-256 recorded in the lock.

## Impact

No studio image builds, so no studio change can be deployed. Containers that are already running keep
working.

## Fix

All 15 URLs now point at `https://snapshot.ubuntu.com/ubuntu/20261107T000000Z/pool/…`. That is the
snapshot the Dockerfile's `UBUNTU_SNAPSHOT` already uses for apt. Versions, sizes and SHA-256 are
unchanged, so the downloaded bytes are identical. `src/__tests__/runtimeLocks.test.ts` fails if a pin
points anywhere other than the Dockerfile's snapshot.

The rest of the image is already pinned to that snapshot through apt, so this makes nothing older.
Moving to the newer OpenSSL update means bumping `UBUNTU_SNAPSHOT` and re-pinning both locks together.
That is a separate decision.

## Verification

- `runtimeLocks.test.ts` failed against the archive URLs and passes with the snapshot URLs. The server
  suite passes (417/417).
- From bananas, all 15 snapshot URLs return 200 with the locked SHA-256.
- Candidate image build on bananas from the fixed tree: passed, including provisioning, staging and verifying
  the analysis runtime (2026-12-17, tagged `studio-media:candidate`).
