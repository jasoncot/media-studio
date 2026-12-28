# Recovery after Docker recreation — 28 December 2026

The operator reported persistent `import_recovery_pending` errors after a Docker
recreation. The API process was healthy, but import/analysis recovery had not
completed. All import workers were stopped; one raster worker remained recorded
running in the previous container's cgroup scope.

The current manager reported that worker unit `not-found`, inactive, with no
control group. The recorded old cgroup directory was also absent. The stop
helper rejected the old container path before checking its absence. That kept
the combined recovery gate closed and left imports unavailable indefinitely.

Operational repair:

- Created a private SQLite backup in the data volume's `recovery-backups`
  directory (219,738,112 bytes); `PRAGMA quick_check` returned `ok`.
- Confirmed no actual analysis worker was running. Stopped the API, acquired
  exclusive workspace ownership, rechecked the missing unit and validated old
  cgroup path, and used the ordinary journal stop accounting to mark the single
  stale record stopped. The bounded raster charge was 20,000 ms.
- Restarted the API. Import capacity returned 200/available/no reason; analysis
  capacity returned 200/ready/no reason. No archive was resubmitted, review
  overwritten, or incomplete job silently restarted.

Permanent fix:

The normal cgroup validation stays strict. Only a missing current-manager unit
and a validated, absent old Docker cgroup permit recovery across container
identities. Existing foreign cgroups, permission errors, malformed/traversing
paths, wrong unit basenames and ambiguous Docker roots remain blocked. The unit
must still be missing at the final check; a replacement unit cannot be mistaken
for an already stopped worker.

539 server tests, typecheck, lint and build passed after the containment fix.
The updated helper also confirmed the real old-container absence proof using a
read-only database connection; it issued no kill/stop because the unit was
missing. Temporary maintenance code was removed. The permanent code fix takes
effect with the next deployment; the running instance was restored through the
guarded metadata repair above.

The optional recognition model is missing from this running build. That is a
separate runtime provisioning issue and did not cause import recovery to fail.
The four-worker CPU implementation continues under its separate plan.
