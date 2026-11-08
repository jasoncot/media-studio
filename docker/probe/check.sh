#!/bin/bash
set -uo pipefail
report=/run/studio-probe-report.json
mkdir -p /run/studio-probe
fail() {
  local reason="$1"
  local detail="${2:-}"
  detail=$(printf '%s' "$detail" | tr -cd '[:alnum:] _.:/@+-' | cut -c1-160)
  printf '{"schema":1,"ok":false,"error":"%s","diagnostic":"%s"}\n' "$reason" "$detail" > "$report"
  exit 0
}
systemctl start user@10001.service || fail user_manager_start_failed
pid1_cgroup=$(awk -F: '$1 == "0" && $2 == "" { print $3 }' /proc/1/cgroup)
scope_count=$(printf '%s\n' "$pid1_cgroup" | grep -oE '/docker-[a-f0-9]{64}\.scope' | wc -l | tr -d ' ')
[ "$scope_count" = 1 ] || fail docker_scope_missing "$pid1_cgroup"
if [[ "$pid1_cgroup" =~ ^(.*/docker-[a-f0-9]{64}\.scope)(/.*)?$ ]]; then
  container_cgroup_root="${BASH_REMATCH[1]}"
else
  fail docker_scope_invalid "$pid1_cgroup"
fi
runtime=/run/user/10001
bus="$runtime/bus"
for _ in $(seq 1 100); do
  [ -S "$bus" ] && break
  sleep 0.1
done
[ -S "$bus" ] || fail user_bus_missing
export XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$bus"
run_as_studio() { runuser -u studio -- env "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS" "$@"; }
run_as_studio systemctl --user is-system-running >/dev/null 2>&1 || fail user_manager_unavailable

bwrap_common=(--unshare-all --unshare-user --disable-userns --die-with-parent --new-session --cap-drop ALL --clearenv)
namespace_args=()
for namespace in mnt net pid user ipc uts cgroup; do
  namespace_args+=(--setenv "HOST_NS_$namespace" "$(readlink "/proc/1/ns/$namespace")")
done
bwrap_suffix=(--ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 --proc /proc --dev /dev --size 67108864 --tmpfs /tmp --remount-ro / --chdir /tmp --)
unit="studio-docker-probe-$$.service"
bwrap_result=$(run_as_studio /usr/bin/setpriv --no-new-privs /usr/bin/bwrap "${bwrap_common[@]}" "${namespace_args[@]}" "${bwrap_suffix[@]}" /usr/bin/dash /usr/local/sbin/studio-probe-bwrap-check 2>&1)
bwrap_status=$?
[ "$bwrap_status" -eq 0 ] || fail bubblewrap_check_failed "$bwrap_result"
[ "$bwrap_result" = bwrap_ok ] || fail bubblewrap_result_invalid

unit="studio-docker-probe-live-$$.service"
live_args=(--user --no-block "--unit=$unit" --property=MemoryMax=2147483648 --property=MemorySwapMax=0 --property=CPUQuota=100% --property=TasksMax=32 --property=KillMode=control-group --property=NoNewPrivileges=yes --property=TimeoutStopSec=5)
run_as_studio systemd-run "${live_args[@]}" /usr/bin/bwrap "${bwrap_common[@]}" "${namespace_args[@]}" "${bwrap_suffix[@]}" /usr/bin/dash /usr/local/sbin/studio-probe-worker || fail worker_start_failed
properties=''
for _ in $(seq 1 100); do
  properties=$(run_as_studio systemctl --user show "$unit" --property=ActiveState,ControlGroup 2>/dev/null) || true
  printf '%s\n' "$properties" | grep -q '^ActiveState=active$' && break
  sleep 0.1
done
cgroup=$(printf '%s\n' "$properties" | sed -n 's/^ControlGroup=//p')
printf '%s\n' "$properties" | grep -q '^ActiveState=active$' || fail worker_not_active
[[ "$cgroup" == "$container_cgroup_root"/user.slice/* && "${cgroup##*/}" == "$unit" && "$cgroup" != *[\"\\]* ]] || fail worker_cgroup_path_invalid "$cgroup"
cgroot="/sys/fs/cgroup$cgroup"
[ "$(cat "$cgroot/memory.max" 2>/dev/null)" = 2147483648 ] || fail worker_memory_limit_invalid
[ "$(cat "$cgroot/memory.swap.max" 2>/dev/null)" = 0 ] || fail worker_swap_limit_invalid
[ "$(cat "$cgroot/pids.max" 2>/dev/null)" = 32 ] || fail worker_task_limit_invalid
read -r quota period < "$cgroot/cpu.max" || fail worker_cpu_limit_missing
[ "$quota" = 100000 ] && [ "$period" = 100000 ] || fail worker_cpu_limit_invalid

namespace_match=false
for pid in $(cat "$cgroot/cgroup.procs" 2>/dev/null); do
  process_matches=true
  for namespace in mnt net pid user ipc uts cgroup; do
    host_ns=$(readlink "/proc/1/ns/$namespace") || continue
    worker_ns=$(readlink "/proc/$pid/ns/$namespace" 2>/dev/null) || { process_matches=false; break; }
    [ "$host_ns" = "$worker_ns" ] && { process_matches=false; break; }
  done
  if [ "$process_matches" = true ]; then namespace_match=true; break; fi
done
[ "$namespace_match" = true ] || fail worker_namespace_process_missing

run_as_studio systemctl --user kill --kill-whom=all --signal=KILL "$unit" >/dev/null 2>&1 || true
run_as_studio systemctl --user stop "$unit" >/dev/null 2>&1 || fail worker_stop_failed
for _ in $(seq 1 100); do
  if [ ! -e "$cgroot/cgroup.events" ] || [ "$(cat "$cgroot/cgroup.events" 2>/dev/null | sed -n 's/^populated //p')" = 0 ]; then break; fi
  sleep 0.05
done
[ ! -e "$cgroot/cgroup.events" ] || [ "$(cat "$cgroot/cgroup.events" 2>/dev/null | sed -n 's/^populated //p')" = 0 ] || fail worker_stop_unconfirmed
printf '{"schema":1,"ok":true,"user":"studio","systemdUserBus":true,"workerExitedCleanly":true,"containerCgroupRoot":"%s","cgroupPath":"%s","limits":{"memoryBytes":2147483648,"swapBytes":0,"cpuQuotaPercent":100,"tasks":32},"bwrap":{"userNamespace":true,"networkIsolated":true,"rootReadOnly":true,"privateTmpBytes":67108864}}\n' "$container_cgroup_root" "$cgroup" > "$report"

