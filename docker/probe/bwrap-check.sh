#!/bin/sh
set -eu
for namespace in mnt net pid user ipc uts cgroup; do
  case "$namespace" in
    mnt) expected="$HOST_NS_mnt" ;;
    net) expected="$HOST_NS_net" ;;
    pid) expected="$HOST_NS_pid" ;;
    user) expected="$HOST_NS_user" ;;
    ipc) expected="$HOST_NS_ipc" ;;
    uts) expected="$HOST_NS_uts" ;;
    cgroup) expected="$HOST_NS_cgroup" ;;
  esac
  actual=$(readlink "/proc/self/ns/$namespace")
  [ "$actual" != "$expected" ] || { printf 'namespace_not_isolated_%s\n' "$namespace"; exit 20; }
done
grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status || { printf 'capabilities_not_dropped\n'; exit 21; }
grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status || { printf 'no_new_privs_missing\n'; exit 22; }
tmp_stats=$(stat -f -c '%b %S' /tmp)
set -- $tmp_stats
tmp_size=$(($1 * $2))
[ "$tmp_size" = 67108864 ] || { printf 'private_tmp_wrong_size_%s\n' "$tmp_size"; exit 23; }
touch /tmp/probe-write
if touch /studio-probe-must-not-write 2>/dev/null; then printf 'root_filesystem_writable\n'; exit 24; fi
[ -z "$(cat /proc/net/route | tail -n +2)" ] || { printf 'network_route_present\n'; exit 25; }
printf 'bwrap_ok\n'

