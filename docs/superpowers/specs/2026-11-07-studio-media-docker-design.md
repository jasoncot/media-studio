# Studio Media Docker Design

## Intent

Package the complete single-studio media service, its pinned analysis runtime, models, Node workers, and Linux worker supervisor into a repeatable Docker deployment. The immediate use is to stop and resume development months later, including on macOS with Docker Desktop, without rebuilding the Python/model runtime on the host.

## Goals

- Build and run the full current intake, import, face/person detection, private review, and render workflow from Docker Compose.
- First support `linux/amd64`, matching the current pinned Python wheels, Ubuntu native package locks, Sharp binaries, and model inventory. Apple Silicon may run this target through Docker Desktop emulation.
- Pin base image and package/runtime inputs; install/provision at image-build time only. Startup must not download dependencies or models.
- Persist all mutable studio state in a named Docker volume. Recreating the container must preserve state; documented reset steps must make deletion explicit.
- Bind the browser interface only to the host loopback address and retain the single-studio credential boundary.
- Keep original media, SQLite data, derived images, secrets, and runtime writable state out of the image layers.
- Add container acceptance that proves readiness, analysis capabilities, worker isolation, review UI access, restart persistence, and clean shutdown on the supported Docker Desktop and Linux targets.

## Non-goals

- macOS-native application or host-side image-processing installation.
- Native ARM64 analysis runtime in this milestone.
- Public-network or production studio deployment guidance, multi-studio service, orchestration, hosted image registry, remote access, backup service, or production security certification.
- Weakening worker isolation or silently falling back to uncontained processing when Docker cannot provide required controls.
- Changing the service's data model, quotas, review behavior, model choices, or image permissions.

## Constraints and current behavior

- The service currently binds only to `127.0.0.1` or `::1`; Docker Desktop port forwarding targets the container interface, so the service needs an explicit container-only bind mode while Compose preserves a loopback-only host bind.
- Analysis workers are launched with `/usr/bin/systemd-run --user`, verified against cgroup v2 limits, then isolated with bubblewrap. Native workers report paths under `/user.slice/`; workers in Docker report that subtree beneath the Docker container scope, such as `/system.slice/docker-<id>.scope/user.slice/...`. Analysis must remain unavailable when these checks fail.
- The committed analysis runtime is Linux x86-64 / CPython 3.12.16, and the private build dependency archives are Ubuntu amd64 packages. The existing runtime cannot simply be copied into an ARM64 image.
- The app currently stores SQLite, originals, and derived files under `STUDIO_MEDIA_DATA_DIRECTORY`, and the analysis runtime has a separate configured absolute path. The container image will own the immutable runtime; the named volume will own studio data.
- Docker Desktop runs Linux containers in a Linux VM. Its documentation describes systemd container requirements including privileged mode, host cgroup namespace, and a writable cgroup mount. Apple Silicon supports cross-architecture emulation, which can be substantially slower for compilation and other compute-heavy operations. References: [Docker Desktop release notes](https://docs.docker.com/desktop/release-notes/) and [Docker multi-platform builds](https://docs.docker.com/build/building/multi-platform/).

## Approaches considered

1. **Full x86-64 Linux image with nested systemd (selected).** Build a single `linux/amd64` image containing Node, application dependencies, the pinned CPython/model runtime, worker sources, systemd, and bubblewrap. Compose starts systemd as PID 1 with the cgroup settings needed by the current worker supervisor. This maximizes fidelity to the existing implementation and keeps host software setup small. On Apple Silicon it uses emulation and may be slow; Compose must grant elevated capabilities inside Docker Desktop's Linux VM to manage nested cgroups.
2. **Containerize intake/import only.** This is easier and more portable, but fails the requirement to resume the complete feature workflow on the Mac.
3. **Redesign workers for Docker's outer container limits or build a native ARM64 runtime.** Reworking isolation would change a security boundary and require new evidence; a native ARM64 runtime would require new Python/native locks and model validation. Both are larger follow-up efforts and would delay a reproducible first image.

The user selected the full-container route and approved starting with the current x86-64 runtime. The image will be treated as a local development/reproducibility artifact, not as production deployment approval.

## Proposed architecture

- Add a multi-stage Dockerfile in `studio-media-server/` using an immutable, digest-pinned Linux amd64 base. Install the exact Node major/minor, npm locked dependencies, systemd and bubblewrap. Build the app/UI and provision the analysis runtime and model assets using the repository's existing hash-checked scripts during the image build.
- Start systemd as container PID 1, enable a dedicated unprivileged operator service account with a persistent user manager, and launch the Node service through a systemd unit. Keep the existing `systemd-run --user` worker flow. Extend cgroup path validation to derive the exact Docker scope containing container PID 1 from its unified cgroup membership; accept a worker path only beneath that scope's `/user.slice/` subtree, with the expected unit name and no traversal. Keep the native `/user.slice/` check unchanged when no Docker scope applies. Continue verifying live kernel limits and worker namespaces; do not grant the app account general root access.
- Add an explicit container-only bind mode that listens on container interfaces while Compose publishes the service only on host `127.0.0.1`; preserve loopback-only Host/Origin validation and place the service on a normal Docker bridge so host-loopback port publishing works. Docker permits outbound connections from this bridge; the app has no runtime outbound dependency, and analysis workers retain bubblewrap network isolation. Native service mode must continue rejecting non-loopback bind addresses.
- Compose uses `platform: linux/amd64`, an explicit writable cgroup v2 mount/namespace configuration, and only the privilege needed to run systemd in the Docker Linux VM. Add a read-only root filesystem where compatible, `no-new-privileges`, resource ceilings, bounded tmpfs, healthcheck and a named data volume. Any exception required for systemd must be documented and tested.
- The operator provides a local `.env` for studio UUID, secret and quota values. Compose passes the data directory inside the volume and points the analysis runtime to the immutable in-image prefix. Secrets are never baked into build args or image layers.
- Add a small documented lifecycle: build; start; visit `/review/`; stop/restart without data loss; view logs/health; back up the named volume using a documented operator procedure; and explicitly remove the volume only when intentionally deleting a studio workspace.
- Add an end-to-end acceptance command using only synthetic/licensed fixtures. Verify image architecture, startup/health, ZIP upload and import, explicit purpose grant, analysis capability probe, contained inference, review/save/render, restart persistence, and graceful stop. A Docker Desktop run on Apple Silicon is required for acceptance; Linux amd64 CI/local results alone do not establish Mac support.

## Security and compatibility acceptance gates

- The container must never start analysis if systemd, cgroup limits, namespaces, network denial, filesystem read-only mounts, or worker binary integrity checks fail.
- Container cgroup validation must match the worker path to the Docker scope that contains PID 1 before reading resource controls or worker membership. Reject another container's scope, missing/ambiguous Docker scope, malformed membership, traversal and wrong unit basenames.
- No Docker socket mount, host filesystem mount beyond the explicit data volume, privileged port, public bind, external reverse proxy, or unconfined worker fallback.
- Confirm whether Docker Desktop's documented nested systemd settings can satisfy the application's exact `systemd-run --user` and cgroup path assumptions. If they cannot, stop and revise the design before replacing those assumptions.
- Acceptance targets Docker Desktop on macOS with Apple Silicon using `linux/amd64` emulation and Linux x86-64 Docker Engine with cgroup v2 where available. Record the exact Docker Desktop/Engine and Compose versions, VM settings, host processor architecture, image digest and Compose config used for acceptance. Apple Silicon emulation performance is recorded as an observation, not a throughput guarantee.
- Verify data and job recovery across container recreation using a disposable studio volume; never use real studio images for packaging acceptance.

## Open implementation decisions

- Exact base image digest and systemd package/runtime choice, selected from maintained amd64 Linux images and pinned in the Dockerfile.
- Whether the existing startup code can run under a containerized user-systemd manager without changes, or whether a narrowly scoped manager integration is needed. The builder check and first container spike must resolve this before committing implementation details.
- The smallest Compose privilege/cgroup configuration that works on Docker Desktop and Linux while retaining the current worker checks.
- Whether the complete acceptance harness can run automatically in the existing CI environment; Docker Desktop on macOS remains a required manual acceptance target if unavailable in CI.

## Future work

Native ARM64 image support can be considered separately after dependency/model availability is audited, full runtime locks are created, and parity plus representative performance are evaluated. Production hardening, backup/restore, and studio rollout approval remain separate decisions.
