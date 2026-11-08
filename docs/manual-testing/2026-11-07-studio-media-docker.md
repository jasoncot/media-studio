# Studio Media Docker acceptance

## Linux amd64 runtime probe

- Result: **PASS** on the current Linux Docker Engine host.
- Probe: systemd user manager started for the non-root `studio` account; a live worker ran beneath the Docker scope containing PID 1; cgroup v2 reported a 2 GiB memory cap, zero swap, 100% CPU quota and 32-task limit; bubblewrap namespace separation, network isolation, read-only root, 64 MiB private temporary filesystem and clean stop all passed.
- Image: `studio-media-runtime-probe:local`, built from `ubuntu:26.04` amd64 digest `sha256:157dc3d6e4a3e4f2c68d12df9df9ed6e808b59af6d4c3757b432b4f519916725`.
- Synthetic media: none used.

## Full service image and lifecycle

- Full image build and image-content checker: **PASS** on Linux amd64. Final image digest `sha256:bbe82770c9e5b78fb003d3e95b520c3541c589fb8ea18fd8a35bca1b3349db8e`; runtime inventory SHA-256 `46846ea4cb3be84c4e43a60b5db797c76f1c3037e09cc7be2ebb11021957ded0`. The image checker verified the pinned Node/Python versions, required app/UI/worker/runtime files, runtime inventory hashes, absence of credentials/media/database artifacts, and that the licensed NASA evaluation photo is excluded from deployed resources.
- Compose lifecycle / persistent volume acceptance: **PASS** on Linux x86-64, Docker Engine 29.5.3, Compose 5.7.0. The harness verified in-container health and API behavior, the exact host-loopback port mapping, synthetic 1 GB resumable ZIP upload with interrupted-transfer recovery and SHA-256 verification, contained analysis/crop and mask review/render/recovery, zero worker charges/live units and registry persistence after container recreation. It cleaned up only its own project and volume.
- macOS Docker Desktop on Apple Silicon: **pending**. Record the Docker Desktop/Engine/Compose versions, VM CPU/memory settings, host architecture, final image ID and build/runtime duration here after running the documented checks on the Mac.
- Direct host-browser reachability: **pending** on a normal Linux host and Docker Desktop for Apple Silicon. In this managed Docker-client environment, the daemon reports the expected `127.0.0.1:<port>` mapping and the container health check passes, but the client process cannot reach the daemon host's loopback from its separate network namespace. This environment limitation prevented validating browser access through the host-published port.
- Browser review, archive import, contained analysis and worker failure behavior: **PASS** through the synthetic full container acceptance; interactive host-browser access remains pending as above.

- A temporary Compose probe confirmed that an internal network produces no published host mapping (`PublishedPort: 0`) while a normal bridge publishes the explicit loopback port. Both probe projects were removed.
- The selected normal bridge permits outbound connections at the Docker network layer. The service has no runtime outbound dependency, and analysis workers retain bubblewrap network isolation, but this setup does not deny service-wide egress.
- Final Linux runtime probe: **PASS** on Docker Engine 29.5.3, Compose 5.7.0; cgroup v2 limits were 2 GiB memory, 0 swap, 100% CPU and 32 tasks; bubblewrap reported user/network namespaces, read-only root and 64 MiB private tmpfs.

No production or Mac compatibility claim is made by the Linux runtime probe alone.
