# Bounded CPU image concurrency

The operator selected configurable CPU concurrency, starting with four image
workers, to use the host's available CPU and memory. This is the approved scope;
the implementation choices below preserve existing permission and resource rules.

## Intent and constraints

Process up to four different images concurrently through the existing isolated
CPU workers. Expose a bounded configuration (1–8); direct application startup
defaults to one for compatibility, while Compose explicitly selects four. Keep
one CPU, 2 GiB, no swap, no network/GPU, 32 tasks and bounded output per worker.
Use the existing models, image geometry, review snapshots and recognition gates.
No live archive or deployment is changed during implementation and synthetic
benchmarking. Preserve old runtimes and unfinished work for rollout.

## Approaches

1. Increase threads on the current worker: does not overlap normalization,
   inference and publication across images; changes model execution settings.
2. Run several copies of the whole service: conflicts with workspace ownership,
   SQLite admission and shared source/derived storage.
3. Use one service with a bounded pool of independent image attempts: selected
   approach. Database operations remain serialized and image work overlaps.

## Configuration and status

Add `STUDIO_MEDIA_ANALYSIS_CONCURRENCY`, integer 1–8. Compose defaults to four,
with container limits of eight CPUs, 16 GiB and 512 tasks, individually
configurable. Document larger-pool sizing; eight workers require more memory
than the four-worker default budget. Report configured slots and active images
through capacity/status. Preserve default-one behavior in existing fixtures and
offline evaluation unless concurrency is explicitly selected.

## Ownership and storage

Persist an active-attempt registry keyed by attempt, with unique work item and
entry keys. Different jobs cannot process the same image concurrently. Migrate
any legacy `analysis_jobs.active_attempt_id` into this registry before recovery.
The legacy field remains a representative active ID for existing API clients,
not the authority for input, publication or cleanup.

Update journal checks, retained original pins and derived ownership to use the
registry and current job state. Immutable reviews and already completed images
remain authoritative. Every stage checks current purpose permission as before.
Each attempt may own only one active native stage; probes remain exclusive.

Cleanup of one image stops and removes only that attempt's workers and private
artifacts. It must not stop a sibling image, remove its pins/reservation, or
mistake its legitimate staging files for failed cleanup. Persist per-attempt
cleanup intents; derive job cleanup-pending state from outstanding intents.
Whole-job cleanup is allowed only after every affected task and worker stops.

## Budget reservations

Keep the existing 120-second image budget (recognition has its existing separate
key), stage bounds, retry limits and one-hour aggregate charged job budget.
The hour is aggregate worker time, not elapsed wall time. Parallel work therefore
reaches the same aggregate limit sooner in wall time; existing continuation
behavior remains applicable.

At worker preparation, transactionally allocate a bounded stage budget from
the image remainder and the job remainder after subtracting other non-stopped
workers' allocations. Persist the allocation on the worker. Its runtime/input
budget cannot expand because another stage finishes. On confirmed stop, charge
only actual elapsed time capped by the allocation, then release the unused
allocation. Maintain `charged + outstanding allocations <= job limit`.

No available budget while siblings hold allocations means wait, not failure or
budget reset. A truly exhausted image fails that work item; an exhausted job
drains admitted work and becomes interrupted when unfinished work remains.

## Scheduling, failures and lifecycle

The coordinator maintains a map of running attempts and fills free slots without
awaiting an entire image. Prefer foreground renders and recognition backfill at
the next free slot, followed by detection work. Skip jobs with no claimable image
so another queued job can use a free slot. One full slot table or busy entry is
temporary capacity, not an error. Resource/budget waits must not create a busy
rescheduling loop.

An image failure/retry releases only its own lease. It cannot demote a shared
processing job to a state that invalidates siblings. A global job interruption,
cancellation or permission end invalidates that job's leases synchronously and
aborts all its in-memory controllers. Cancellation waits for every affected task,
confirmed worker stop and scoped cleanup before acknowledging completion.
Other jobs retain their own ownership. An unconfirmed stop blocks new admission
and preserves the affected resources/cleanup intent.

Shutdown/recovery invalidates all active leases before awaiting worker stops,
then reconciles pins and orphan artifacts. Interrupted work remains resumable
through the existing retry/continuation rules. No active image or worker can
publish after its lease ends. Multiple cancellation calls share one operation.

## Validation

Use synthetic fixtures to prove: four images really overlap; the fifth waits;
one and four worker limits; no duplicate entry/attempt stage; one completion
does not kill/clean siblings; cross-job progress; aggregate budget reservations
and unused release; transient failure isolation; cancellation/revocation of all
affected images; blocked-stop retention; close/recovery with multiple images;
render and recognition coexistence; current job counts and no resource leaks.

Run the full repository checks and independent review. Benchmark identical
synthetic batches at one and four slots in a disposable contained-runtime
deployment. Report measured throughput and actual overlap, not an assumed 4×
speedup. Real archive throughput and production rollout remain separate checks.
