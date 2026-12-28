# Analysis throughput investigation — 28 December 2026

Read-only inspection found 40 logical CPUs and roughly 82 GiB available host
memory. The running studio container was limited to four CPUs and 8 GiB, using
roughly one CPU core and less than 1 GiB. Its active job requested both crop and
exclusion analysis. The recognition backfill planner was stopped.

The host has an RTX 2080 Ti and a Quadro P4000. The application does not request
GPU devices, and its inner worker boundary explicitly denies GPU access. OpenCV
and MediaPipe choose CPU execution, OpenCV/BLAS use one thread, and each worker
has a one-core quota and 2 GiB limit. The coordinator serializes image work.
Raising the Compose limits alone does not remove those application limits.

An immediate bottleneck was repeated worker-history materialization. Each worker
start, input validation and stop could load every historical worker, repeatedly
parse the large job request, and issue per-row budget queries. Frame-level
attempt checks also parsed job selections although they only need ownership,
permission and budget metadata.

Read-only metadata measurements (not an image-throughput benchmark):

| Operation | Measurement |
| --- | --- |
| Old history lookup subset, 3,593 worker records, omitting some budget queries | 3,354 ms |
| New actual single-worker lookup, mean of 100 calls | 0.135 ms |
| New active-worker listing, mean of 100 calls, without applying the new index to the live DB | 3.327 ms |
| New complete historical listing, 3,625 records | 618.53 ms |

The fix uses primary-key worker lookups, narrow job projections, and active-only
worker queries in stop/recovery/publication checks. Migration 26 adds a partial
index for non-stopped workers. Historical audit records remain stored and the
permission, ownership, image/job budgets and worker-stop checks stay in effect.
A regression with 64 stopped records exposed 270 SQL preparations during input
validation; the fixed validation passes a constant bound of fewer than 32.

529 server tests, 141 UI tests, all typechecks, lint, build and an independent
review passed. The native synthetic smoke passed with the updated API against
the existing verified CPU worker runtime in a disposable container, which was
then removed. This checks compatibility with existing worker assets; ordinary
full builds still recalculate the analysis fingerprint and require an explicit
continuation when it differs from an interrupted job.

Pending work:

- Deploy through a controlled update while preserving the existing runtime and
  unfinished job state; verify fingerprints before retrying or explicitly
  continuing remaining work on a new build.
- Measure real images per minute and per-stage time after deployment. The
  metadata figures above do not establish an end-to-end speedup.
- Add configurable, bounded parallel image workers, with corresponding job
  ownership, cancellation, recovery and quota tests; benchmark four workers
  before increasing concurrency or container resource limits.
- Profile model execution versus worker startup and bookkeeping before selecting
  a GPU backend. GPU support needs an explicit runtime/device-boundary change
  and output/quality validation; it is not a Compose-only switch.

The active deployment and archive were not modified during the investigation.
Temporary diagnostic code used a read-only database connection and was removed.
