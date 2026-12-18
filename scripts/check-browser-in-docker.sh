#!/bin/sh
# Runs the Playwright browser tests (test/browser) inside the studio image, where systemd, bubblewrap
# and cgroup v2 exist. Run from studio-media-server/ on a Linux Docker host that already has
# studio-media:local built. Hosts that restrict user namespaces need the studio-media-container
# AppArmor profile loaded (README, "Linux hosts that restrict user namespaces").
set -eu
cd "$(dirname "$0")/.."
image=studio-media-browser-test:local
name="studio-browser-test-$$"
work=$(mktemp -d "${TMPDIR:-/tmp}/studio-browser.XXXXXX")
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  # Files written as the studio user (uid 10001) need root to remove.
  docker run --rm -v "$work:/w" --entrypoint /bin/sh studio-media:local -c 'rm -rf /w/* /w/.[!.]* /w/..?*' >/dev/null 2>&1 || true
  rmdir "$work" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

docker build -t "$image" - < docker/browser-test/Dockerfile

# A writable copy of the sources; node_modules comes from the image.
tar --exclude=./node_modules --exclude=./dist --exclude=./.env --exclude=./test-results --exclude=./.analysis-runtime \
    --exclude=./.analysis-build --exclude=./.analysis-wheelhouse -cf - . | tar -C "$work" -xf -

apparmor=""
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]; then
  apparmor="--security-opt apparmor=studio-media-container"
fi
# Same privileges as compose.yml; a throwaway identity for the image's own service, which is stopped below.
# shellcheck disable=SC2086
docker run -d --name "$name" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw $apparmor \
  --tmpfs /run --tmpfs /run/lock \
  -e STUDIO_MEDIA_STUDIO_ID="$(cat /proc/sys/kernel/random/uuid)" \
  -e STUDIO_MEDIA_ADMIN_SECRET="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" \
  -v "$work:/w" "$image" /sbin/init >/dev/null

state=""
for _ in $(seq 1 90); do
  state=$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)
  case "$state" in running|degraded) break ;; esac
  sleep 2
done
case "$state" in running|degraded) ;; *) echo "systemd did not start: ${state:-no answer}" >&2; exit 1 ;; esac
docker exec "$name" systemctl stop studio-media.service

# review.spec.ts saves its accepted screenshot under the repository's docs/ folder, one level above this
# checkout: in the container that is /docs, discarded with it, so the tracked screenshot is left alone.
docker exec "$name" sh -c 'mkdir -p /w/node_modules /w/.tmp /docs \
  && for p in /app/node_modules/* /app/node_modules/.bin; do ln -s "$p" /w/node_modules/; done \
  && chown -R 10001:10001 /w /docs'

# The image's STUDIO_MEDIA_* defaults point at its own build; the fixture must use this checkout's.
as_studio() {
  docker exec -u 10001 -w /w -e HOME=/w/.tmp -e TMPDIR=/w/.tmp -e CI=1 \
    -e XDG_RUNTIME_DIR=/run/user/10001 -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/10001/bus \
    -e PLAYWRIGHT_BROWSERS_PATH=/opt/playwright -e STUDIO_BROWSER_ANALYSIS_RUNTIME_DIRECTORY=/opt/studio-analysis-runtime "$name" \
    env -u STUDIO_MEDIA_REVIEW_UI_DIRECTORY -u STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY -u STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY \
        -u STUDIO_MEDIA_DATA_DIRECTORY -u STUDIO_MEDIA_BIND_HOST -u STUDIO_MEDIA_STUDIO_ID -u STUDIO_MEDIA_ADMIN_SECRET "$@"
}
as_studio npm run build
# The image's analysis runtime holds Python workers for its own build only, and its manifest names its own
# absolute path; add this checkout's workers to it (in this throwaway container) instead of moving it.
docker exec -w /w "$name" sh -c 'node scripts/stage-analysis-workers.mjs --directory /opt/studio-analysis-runtime \
  && chgrp -R studio /opt/studio-analysis-runtime && chmod -R g+rX /opt/studio-analysis-runtime'
as_studio npm run test:browser
