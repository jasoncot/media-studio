# Studio Media Docker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Package the full single-studio service and pinned analysis runtime in a repeatable `linux/amd64` Docker Compose deployment that can be resumed on macOS Docker Desktop.

**Architecture:** Build one digest-pinned Linux image containing Node, the service, UI, Python/model runtime, systemd and bubblewrap. Run systemd as PID 1 with a dedicated non-root service user and the existing `systemd-run --user` worker path. Compose persists studio state in a named volume and publishes the internal container listener only on host loopback; analysis stays unavailable unless all existing isolation probes pass.

**Tech Stack:** Docker BuildKit, Docker Compose, Ubuntu amd64, Node 24.18.0, CPython 3.12.16, pinned npm/Python/model inputs, systemd, bubblewrap, TypeScript/Vitest.

**Spec:** `docs/superpowers/specs/2026-11-07-studio-media-docker-design.md`

## Global Constraints

- Target `linux/amd64`; native ARM64 is out of scope.
- Run the complete app, model runtime and worker manager inside Docker; no host-installed application or Python runtime.
- Pin the base image by digest and pin OS packages, npm packages, Python wheels and model assets; do not download on service startup.
- Preserve `/usr/bin/systemd-run --user`, cgroup v2 enforcement and bubblewrap isolation; in container mode accept worker cgroup paths only beneath the Docker scope containing PID 1 and its `/user.slice/` subtree; no fallback to uncontained processing.
- Only an explicit container-mode setting may bind inside the container; Compose publishes the port on `127.0.0.1` only and request Host/Origin validation remains loopback-only.
- Keep credentials and mutable media/SQLite/derived data out of image layers; persist mutable state in a named volume.
- Use only licensed/synthetic fixtures for container acceptance. Docker Desktop Apple Silicon emulation is a required manual acceptance target. Host-browser reachability must also be manually checked when the Docker client and daemon run in separate network namespaces.
- This is a local development/reproducibility artifact, not production deployment approval.
- Run all commands below from the repository root; npm commands use `--prefix studio-media-server` so paths stay explicit.

## Review Focus

- Nested systemd reports worker cgroups beneath the Docker container scope — Tasks 1 and 2 prove and validate only that exact parent scope.
- A published loopback host port is unreachable because the app binds only to container loopback — Task 2 covers the explicit container-only bind mode and negative native-mode tests.
- Systemd/cgroup privilege settings accidentally allow analysis when isolation checks fail — Tasks 1 and 5 assert required failure behavior.
- Runtime files or credentials leak into image layers or generated artifacts — Task 3 inspects image contents and secret absence.
- Container recreation loses or deletes studio state — Tasks 4 and 5 verify persistence and explicit volume removal semantics.

---

### Task 1: Prove nested systemd and worker isolation in Docker

**Files:**
- Create: `studio-media-server/docker/probe/Dockerfile`
- Create: `studio-media-server/docker/probe/entrypoint.sh`
- Create: `studio-media-server/docker/probe/check.sh`
- Test: `studio-media-server/scripts/check-docker-runtime.mjs`

**Interfaces:**
- Produces a reusable Docker runtime probe used by the final image and acceptance harness.
- Probe output is machine-readable JSON containing systemd user bus readiness, PID 1's unified cgroup path, the worker's full cgroup path and limits, bwrap namespace/network/filesystem results, and a single explicit pass/fail status.

- [ ] **Step 1: Write the failing probe assertions**

  Add assertions for the `studio` non-root user manager, a PID 1 path containing exactly one Docker scope, a worker unit below that scope's `/user.slice/` subtree, cgroup v2 limits (2 GiB memory, zero swap, 100% CPU, 32 tasks), bubblewrap private network/read-only root/tmpfs checks, and clean worker stop. Assert malformed/ambiguous scope paths and missing capabilities fail; never start a worker outside the required sandbox.

- [ ] **Step 2: Run the Docker probe on Linux x86-64**

  Run: `node studio-media-server/scripts/check-docker-runtime.mjs --probe-only`
  Expected: FAIL until the probe image and manager configuration exist.

- [ ] **Step 3: Implement the minimal probe image and startup**

  Use a digest-pinned Ubuntu amd64 base, systemd PID 1, cgroup v2, a dedicated unprivileged `studio` account with a persistent user manager, and bubblewrap. Configure only the Docker privileges and cgroup mount needed for nested systemd. Keep the probe's exact result JSON bounded and free of host paths/secrets.

- [ ] **Step 4: Run probe and classify supported hosts**

  Run: `node studio-media-server/scripts/check-docker-runtime.mjs --probe-only`
  Expected: PASS on the current Linux Docker host; document Docker Desktop Apple Silicon as pending until run there. If worker isolation or cgroup path assumptions fail, stop implementation and revise the approved design before proceeding.

- [ ] **Step 5: Commit the probe**

  ```bash
  git add studio-media-server/docker/probe studio-media-server/scripts/check-docker-runtime.mjs
  git commit -m "test: probe nested studio worker runtime"
  ```

### Task 2: Add explicit container-only listener mode

**Files:**
- Modify: `studio-media-server/src/config.ts`
- Modify: `studio-media-server/src/service.ts`
- Modify: `studio-media-server/src/workers/linuxContainment.ts`
- Test: `studio-media-server/src/__tests__/config.test.ts`
- Test: `studio-media-server/src/__tests__/service.test.ts`
- Test: `studio-media-server/src/http/__tests__/originGuard.test.ts`
- Test: `studio-media-server/src/workers/__tests__/linuxContainment.test.ts`

**Interfaces:**
- `parseStudioConfig(env)` accepts `STUDIO_MEDIA_CONTAINER_MODE=1` only as an explicit Docker deployment switch.
- Native mode continues accepting only `127.0.0.1` and `::1`; container mode may bind `0.0.0.0`, but Host/Origin validation remains loopback and same-port only.
- `cgroupRoot(path, run, pid1Cgroup?)` preserves native `/user.slice/` paths and accepts Docker worker paths only beneath the unique validated scope from unified PID 1 membership; worker basename must equal `run.unitName`.

- [ ] **Step 1: Add failing config and request tests**

  Verify native mode rejects `0.0.0.0`; container mode accepts it only when the explicit flag equals `1`; invalid flag values fail closed; container requests with loopback Host/Origin pass; non-loopback Host/Origin and mismatched ports fail. Add `linuxContainment` tests proving a worker path under the exact PID 1 Docker scope passes, a sibling/foreign scope or malformed `/proc/1/cgroup` fails, and native `/user.slice/` behavior remains unchanged.

- [ ] **Step 2: Run targeted tests and confirm failure**

  Run: `npm --prefix studio-media-server test -- --run src/__tests__/config.test.ts src/__tests__/service.test.ts src/http/__tests__/originGuard.test.ts`
  Expected: FAIL on container-mode behavior.

- [ ] **Step 3: Implement the explicit bind mode**

  Preserve the default native loopback path. Add the container-only configuration branch without changing `requireLoopbackOrigin`'s loopback Host/Origin policy. Ensure the ready event advertises the host-loopback URL in container mode rather than `0.0.0.0`. Update `cgroupRoot` to derive the unique Docker scope from PID 1's `0::` cgroup entry and permit only worker paths under that scope's `/user.slice/`; reject traversal, malformed/ambiguous scopes, sibling/foreign scope paths and wrong unit basenames. Keep native host path handling unchanged.

- [ ] **Step 4: Run targeted tests**

  Run: `npm --prefix studio-media-server test -- --run src/__tests__/config.test.ts src/__tests__/service.test.ts src/http/__tests__/originGuard.test.ts`
  Expected: PASS; ordinary service startup still rejects non-loopback binds; cgroup tests reject sibling/foreign container paths and preserve native worker behavior.

- [ ] **Step 5: Commit the listener mode**

  ```bash
  git add studio-media-server/src/config.ts studio-media-server/src/service.ts studio-media-server/src/__tests__/config.test.ts studio-media-server/src/__tests__/service.test.ts studio-media-server/src/http/__tests__/originGuard.test.ts
  git commit -m "feat: add guarded studio container bind mode"
  ```

### Task 3: Build the immutable full-service image

**Files:**
- Create: `studio-media-server/Dockerfile`
- Create: `studio-media-server/.dockerignore`
- Modify: `studio-media-server/runtime/README.md`
- Test: `studio-media-server/scripts/check-docker-image.mjs`

**Interfaces:**
- Build target is `linux/amd64` and produces `/app/dist`, `/app/node_modules`, `/opt/studio-analysis-runtime`, systemd and bubblewrap.
- The image sets `STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY=/opt/studio-analysis-runtime`, `STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY=/app/dist/workers`, `STUDIO_MEDIA_REVIEW_UI_DIRECTORY=/app/dist/ui`, and container mode explicitly.

- [ ] **Step 1: Write image-content and reproducibility assertions**

  Add a checker that inspects the image architecture, embedded runtime inventory and hashes, application/UI/worker files, pinned Node and Python versions, and absence of `.env`, test outputs, local `.analysis-runtime`, source media, SQLite files and build credentials.

- [ ] **Step 2: Run the image checker against a placeholder image**

  Run: `node studio-media-server/scripts/check-docker-image.mjs --build`
  Expected: FAIL because the Dockerfile is not present.

- [ ] **Step 3: Implement a multi-stage pinned image build**

  Use a digest-pinned Ubuntu amd64 base compatible with the locked private sysroot. Pin OS package inputs and Node 24.18.0. Install locked npm dependencies, build UI/service/workers, provision CPython/models from committed SHA-256 locks during build, stage analysis workers, verify runtime inventory, and copy only required artifacts into the final image. Do not accept credentials as build arguments or mount the Docker socket.

- [ ] **Step 4: Build and inspect the image**

  Run: `node studio-media-server/scripts/check-docker-image.mjs --build`
  Expected: PASS with exact version/hash report and no secret/data matches. Build for `linux/amd64`; report emulation-only build duration separately.

- [ ] **Step 5: Commit image packaging**

  ```bash
  git add studio-media-server/Dockerfile studio-media-server/.dockerignore studio-media-server/runtime/README.md studio-media-server/scripts/check-docker-image.mjs
  git commit -m "build: package pinned studio analysis runtime"
  ```

### Task 4: Add Compose lifecycle and persistent private data

**Files:**
- Create: `studio-media-server/compose.yml`
- Create: `studio-media-server/docker/systemd-entrypoint.sh`
- Create: `studio-media-server/docker/studio-media.service`
- Create: `studio-media-server/docker/studio-user-manager.service`
- Modify: `studio-media-server/.env.example`
- Test: `studio-media-server/scripts/check-compose-config.mjs`

**Interfaces:**
- `docker compose up -d` starts the fully contained service; `docker compose down` preserves the named studio volume.
- Compose publishes `${STUDIO_MEDIA_HOST_PORT:-8792}` only on `127.0.0.1`, passes the data volume at `/var/lib/studio-media`, and supplies credentials through a local runtime secret/environment file, never image layers.
- Compose pins `platform: linux/amd64`, sets the cgroup/systemd options validated in Task 1, declares bounded CPU/memory/tmpfs, and uses a normal bridge so loopback-published access works. Docker permits service-level egress; the app has no runtime outbound dependency and analysis workers retain bubblewrap network isolation.

- [ ] **Step 1: Write failing Compose contract tests**

  Assert service platform, loopback-only published port, named-volume persistence, runtime and data mounts, required systemd/cgroup settings, no Docker socket or host data mounts, healthcheck, non-root application service, and secret/environment file exclusion from the image build context.

- [ ] **Step 2: Run contract tests**

  Run: `node studio-media-server/scripts/check-compose-config.mjs`
  Expected: FAIL until Compose files exist.

- [ ] **Step 3: Implement systemd units and Compose setup**

  Start systemd as PID 1; start the `studio` user manager before the app service; load credentials from a runtime-only secret file; run the service non-root; mount the data volume with private permissions; configure loopback-only host forwarding; add healthcheck, resource limits, bounded tmpfs, stop grace period and restart policy. Keep only mutable app storage writable.

- [ ] **Step 4: Validate Compose and lifecycle**

  Run: `docker compose -f studio-media-server/compose.yml config --quiet`
  Run: `node studio-media-server/scripts/check-compose-config.mjs`
  Expected: both PASS; the checker rejects public host binds and unexpected mounts.

- [ ] **Step 5: Commit Compose lifecycle**

  ```bash
  git add studio-media-server/compose.yml studio-media-server/docker/systemd-entrypoint.sh studio-media-server/docker/studio-media.service studio-media-server/docker/studio-user-manager.service studio-media-server/.env.example studio-media-server/scripts/check-compose-config.mjs
  git commit -m "build: add private studio compose deployment"
  ```

### Task 5: Verify the complete container workflow and persistence

**Files:**
- Create: `studio-media-server/scripts/check-docker.mjs`
- Modify: `studio-media-server/package.json`
- Test: `studio-media-server/scripts/check-docker.mjs`

**Interfaces:**
- `npm run test:docker` builds and starts the Compose deployment using a disposable test studio and volume, prints a bounded summary, and always shuts down/removes only its own test resources.
- `node scripts/check-docker.mjs --help` prints options and exits without contacting Docker.
- The acceptance flow uses a small licensed/synthetic ZIP and tests the real HTTP/API boundary.

- [ ] **Step 1: Write failing full-flow assertions**

  Verify ready/health, loopback-only URL, import worker capacity, analysis worker capacity, resumable upload and byte verification, ZIP import, explicit `crop_review` grant, contained analysis, private review API/UI, saved crop/mask review, render publication, restart/recovery, and orderly shutdown. Also verify a failed worker isolation probe denies analysis and that no source archive/image route is exposed.

- [ ] **Step 2: Run acceptance and verify failure before implementation**

  Run: `npm --prefix studio-media-server run test:docker`
  Expected: FAIL against missing harness or incomplete image/service behavior.

- [ ] **Step 3: Implement the bounded acceptance harness**

  Use a unique Compose project name and disposable named volume, generate test-only credentials at runtime, exercise the real endpoints, check persisted state after container recreation, capture only non-sensitive stage/count/timing summaries, and use `finally` cleanup scoped to the unique test project. Never delete a user's regular Compose volume.

- [ ] **Step 4: Run Docker acceptance and existing regressions**

  Run: `npm --prefix studio-media-server run test:docker`
  Run: `npm --prefix studio-media-server test && npm --prefix studio-media-server run test:ui && npm --prefix studio-media-server run typecheck && npm --prefix studio-media-server run typecheck:ui && npm --prefix studio-media-server run typecheck:browser && npm --prefix studio-media-server run lint && npm --prefix studio-media-server run build`
  Expected: Docker end-to-end PASS and all existing studio checks PASS. Then run full acceptance on Docker Desktop Apple Silicon; record Docker/Desktop/Compose versions, VM settings, image digest, host architecture, duration and any unsupported capability. Do not claim Mac support before this run passes.

- [ ] **Step 5: Commit container acceptance**

  ```bash
  git add studio-media-server/scripts/check-docker.mjs studio-media-server/package.json
  git commit -m "test: verify complete studio docker workflow"
  ```

### Task 6: Document setup, lifecycle, recovery and limitations

**Files:**
- Modify: `studio-media-server/README.md`
- Modify: `studio-media-server/runtime/README.md`
- Create: `docs/manual-testing/2026-11-07-studio-media-docker.md`

**Interfaces:**
- README provides exact build/start/login/stop/restart/log/health/backup/reset commands, describes Apple Silicon amd64 emulation, and clearly labels the local container privilege model and non-production status.
- Acceptance record reports only actual platform results; Docker Desktop results remain pending until run on a Mac.

- [ ] **Step 1: Add documentation acceptance checklist**

  Record the documented commands and confirm they match the Compose service, volume, image tag, secret file and harness behavior. Include how to remove a disposable test deployment without deleting a regular studio volume.

- [ ] **Step 2: Check documentation against rendered help/config**

  Run: `docker compose -f studio-media-server/compose.yml config --quiet`
  Run: `node studio-media-server/scripts/check-docker.mjs --help`
  Expected: documented Compose project, port, volume and helper options match actual output.

- [ ] **Step 3: Document support and operational boundary**

  Add clean setup instructions and exact Docker Desktop VM prerequisites, first start/restart flow, volume persistence and backup/reset guidance, local-only access, emulation resource warning, required systemd privileges inside Docker's Linux VM, recovery behavior, and non-production caveats. Link exact acceptance evidence.

- [ ] **Step 4: Review final docs and acceptance record**

  Run: `git diff --check`
  Run: `npm --prefix studio-media-server run test:docker`
  Expected: clean diff and current acceptance evidence; pending Mac run is explicitly marked pending.

- [ ] **Step 5: Commit operator docs**

  ```bash
  git add studio-media-server/README.md studio-media-server/runtime/README.md docs/manual-testing/2026-11-07-studio-media-docker.md
  git commit -m "docs: document studio docker workflow"
  ```

## Execution Notes

- Use an isolated git worktree for implementation.
- Task 1 is a hard feasibility gate. If Docker Desktop cannot satisfy the existing cgroup and worker isolation checks, pause and revise the approved design with the user before changing the isolation architecture.
- Build and verification may require network access to fetch hash-pinned base layers, npm packages, Python source/wheels, models and OS archives. All such fetches occur at explicit build time; the running image remains offline-capable.
- Run the Docker Desktop acceptance on the user's Apple Silicon Mac or an equivalent Docker Desktop host; current Linux Docker verification is not a substitute.
