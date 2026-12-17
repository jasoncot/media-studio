---
id: BUG-028
category: BUG
risk: high
area: studio-media-server (Docker deployment)
status: fixed
files:
  - studio-media-server/docker/apparmor/studio-media-container
  - studio-media-server/compose.apparmor.yml
  - studio-media-server/scripts/check-compose-config.mjs
  - studio-media-server/README.md
---

# Studio import and analysis workers cannot start on Ubuntu 23.10+ Docker hosts

## What

Every import and analysis worker runs inside bubblewrap, which creates a user namespace as the
container's unprivileged `studio` user. Ubuntu 23.10 and later set
`kernel.apparmor_restrict_unprivileged_userns=1`. With that setting, an unconfined process that
creates a user namespace is moved to the `unprivileged_userns` AppArmor profile, which denies
`CAP_SYS_ADMIN` inside the new namespace. The Compose service is privileged, so Docker runs it
unconfined, and bubblewrap fails before the worker starts.

`linuxWorkerRunner.capabilities()` and the analysis equivalent catch the failure and report only a
reason code, so nothing in the container log says why.

## Evidence

On bananas (Ubuntu 24.04.5, kernel 6.8.0-149, Docker 29.10.1, apparmor 4.0.1), 2026-12-17:

- `GET /api/v1/import-capacity` reported `worker_isolation_unavailable`, and
  `GET /api/v1/analysis/capacity` reported `analysis_isolation_unavailable` for all five stages.
  The studio had no submissions.
- The container journal showed every worker unit exiting with status 1 right after a kernel
  `apparmor="AUDIT" operation="userns_create" info="Userns create - transitioning profile"`.
- By hand inside the container, as `studio`: `bwrap --unshare-user --ro-bind / / -- true` failed
  with `setting up uid map: Permission denied`. The probe's own arguments failed with
  `loopback: Failed RTM_NEWADDR: Operation not permitted`.
- `unshare -U -r true` as a normal user on the host itself failed the same way, with
  `apparmor="DENIED" operation="capable" profile="unprivileged_userns" capname="sys_admin"`.
  So this is host policy, not the image.
- Throwaway privileged containers from the same image: unconfined (the Compose default) failed
  both checks. Under Ubuntu's stock `lxc-usernsexec` profile, which is `flags=(unconfined)` plus
  `userns,`, both passed (`bwrap_userns_ok`, `bwrap_probe_args_ok`). Docker applies a named
  profile even with `--privileged`.

The Linux runtime probe in the
[Docker acceptance record](../manual-testing/2026-11-07-studio-media-docker.md) passed on a
different host that did not have this restriction.

## Impact

On these hosts, uploads and metadata work, but no ZIP can be imported and no image can be
analysed or reviewed. The failure only shows as a reason code on the capacity routes.

## Fix

- `studio-media-server/docker/apparmor/studio-media-container`: a host profile that is
  `flags=(unconfined)`, like the privileged container's default, and adds only `userns,`. It does
  not lift the restriction for the rest of the host, unlike setting the sysctl to 0.
- `studio-media-server/compose.apparmor.yml`: an opt-in Compose layer that adds
  `security_opt: apparmor=studio-media-container`. It is opt-in because Docker refuses to start a
  container whose named profile is not loaded (checked on bananas:
  `unable to apply apparmor profile`). Hosts without the restriction are unchanged.
- The README's Docker section gives the host steps. `.dockerignore` keeps both host-only files out
  of the image build context.
- `scripts/check-compose-config.mjs` now requires the profile and the layer, and checks that the
  layered configuration resolves with the profile and still publishes only on loopback.

## Verification

- `scripts/check-compose-config.mjs` failed with `compose_apparmor_override_missing` before the
  files existed and passed afterwards. It was run on bananas, because the laptop has no
  `docker compose` plugin.
- `apparmor_parser --skip-kernel-load` on bananas parsed the profile as `Mode: unconfined` with
  `userns,`.
- Live check on bananas, 2026-12-17: loaded the profile, then recreated the container with
  `compose.apparmor.yml` (same image, same `studio-data` volume). Docker reported the container's
  profile as `studio-media-container`. `GET /api/v1/import-capacity` changed from
  `worker_isolation_unavailable` to `available: true`, and all five analysis stages changed from
  `analysis_isolation_unavailable` to available. These capacity checks start a real sandboxed
  worker and check its isolation proofs. No ZIP was imported, because the studio has no
  submissions yet.

## Follow-up (not done here)

The capacity probes discard bubblewrap's stderr. A short private log line with the failing step
would have pointed at this in minutes. The planned setup status page should also explain
`worker_isolation_unavailable`.
