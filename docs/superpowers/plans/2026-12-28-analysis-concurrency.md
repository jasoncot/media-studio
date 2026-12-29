# Bounded Analysis Concurrency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Process four independent images at once using the existing isolated CPU runtime, with configurable limits and verified cancellation/recovery.

**Architecture:** A persisted active-attempt registry replaces the single job pointer as ownership authority. Worker allocations reserve the aggregate job budget. A bounded coordinator pool runs independent attempts and scopes publication/cleanup to each attempt.

**Tech Stack:** Node 24, TypeScript, SQLite, React, existing systemd/bubblewrap workers.

**Spec:** [CPU concurrency design](../specs/2026-12-28-analysis-concurrency-design.md)

## Global Constraints

- Configured concurrency 1–8; direct startup defaults one, Compose explicitly four.
- Preserve 120-second image and one-hour aggregate job budgets, stage bounds and retries. Recognition keeps its separate image budget key.
- Workers keep one CPU, 2 GiB, no swap, 32 tasks, no network/GPU and bounded output.
- Different jobs cannot concurrently own the same image. One attempt cannot run two native stages concurrently.
- Stop proof, current purpose grants and immutable reviews remain authoritative. No live deployment/archive changes during implementation and synthetic benchmarks.

## Review Focus

- A short image finishes while another is inferring: publication and cleanup must not stop or remove the sibling (Tasks 1/2).
- Aggregate budget has less time than several stages request: reservations must prevent overspending and waiting must not spin (Tasks 1/2).
- One job loses permission while another runs: all affected attempts stop; unrelated ownership stays valid (Task 2).
- An input/worker survives process death: registry invalidation precedes stop/reconciliation, retaining resources when stop is unconfirmed (Tasks 1/2).
- Same image appears in multiple queued jobs, or a higher-priority render arrives: no duplicate entry lease or starvation from an unclaimable job (Tasks 1/2).

### Task 1: Persisted attempt ownership and stage allocations

**Files:** `src/storage/migrations.ts`, `src/analysis/analysisJournal.ts`, `src/analysis/analysisTypes.ts`, `src/derived/{derivedStore,derivedTypes,derivedCleanup,derivedPublication}.ts`, `src/originals/retainedInputs.ts`; journal, derived and source fixtures/tests.

**Interfaces:** `createAnalysisJournal` accepts optional `concurrency=1`; `claimNext(jobId?:string)` targets a job when supplied; `isActiveAttempt(id:string):boolean` checks registry/current job state; existing public job pointer remains a representative ID. `DerivedContext.stopped(jobId:string,attemptId?:string)` scopes native stop checks.

- [x] Add failing tests for four leases/fifth blocked, unique entry ownership across jobs, per-attempt stage exclusivity, independent stop/publication, and reserved-budget release. Assert `charged + allocations <= 3600000` before/after overlapping stops.
- [x] Run focused tests; expected missing APIs or concurrency failures.
- [x] Add migration 27: active registry with unique work/entry, legacy pointer adoption, pointer-maintenance and job-end invalidation triggers; nullable worker allocation column; per-attempt cleanup-intent table for Task 2.
- [x] Implement atomic claims and stage allocations; avoid archive-sized job parsing. Preserve default-one behavior, all audit rows and legacy stopped-worker budgets. Temporary reservation exhaustion waits; permanent image/job exhaustion stays distinguishable.
- [x] Replace original/derived single-pointer ownership with registry checks. Scope publication/cleanup stop checks and stale pin reconciliation to an attempt. Update synthetic fixture ownership changes to exercise the new authority.
- [x] Run `npm test -- src/analysis/__tests__/analysisJournal.test.ts src/derived/__tests__ src/originals/__tests__` and typecheck; expected PASS. Commit this slice.

### Task 2: Concurrent coordinator and lifecycle

**Files:** `src/analysis/analysisCoordinator.ts`, new `src/analysis/analysisAttemptCleanup.ts`, `src/analysis/{analysisExecution,renderExecution,analysisLifecycle}.ts`, `src/mediaSubsystem.ts`; coordinator fixture and new `analysisConcurrency.test.ts`.

**Interfaces:** Coordinator consumes Task 1 claims/leases/allocations; internal running map owns one AbortController and completion per attempt. Cleanup helper persists/removes attempt intents and reports own cleanup success, independently of sibling staging. Configuration limit is consumed from `config.analysisConcurrency ?? 1` until Task 3 wires it explicitly.

- [x] Add failing gated tests proving four overlapping inferences and fifth waiting; one completion leaves siblings/pins alive; another job uses an otherwise free slot; duplicate entry waits without blocking another job.
- [x] Add failing tests for transient retry isolation, all-attempt cancellation, permission end, shutdown/recovery, global blocked stop, exact budget exhaustion/drain and temporary allocation wait without a busy loop.
- [x] Run focused concurrency tests; expected serial behavior/lifecycle failures.
- [x] Replace the single current attempt with a bounded map and nonblocking scheduler. Prefer render/recognition at free slots; skip blocked jobs. Separate internal completion wakeups from external capacity retries to avoid spinning.
- [x] Scope cleanup/commit stop proof to attempt; retain durable per-attempt cleanup intents. Cancel/interrupt all controllers for the affected job; wait for their completion before job cleanup. Prevent lifecycle sweep from cleaning a processing job's legitimate sibling work.
- [x] Invalidate all leases before recovery/shutdown awaits. Keep original retry and current-runtime continuation contracts.
- [x] Run all server tests, typecheck and lint; expected PASS. Commit this slice.

### Task 3: Configuration, resource envelope and status

**Files:** `src/config.ts`, `.env.example`, `compose.yml`, `src/mediaSubsystem.ts`, `src/analysis/{analysisService,analysisTypes}.ts`, `ui/src/{studioApi,status/StatusPage}.tsx` (studioApi remains `.ts`), config/HTTP/UI tests, `scripts/check-compose-config.mjs`, README.

**Interfaces:** `StudioConfig.analysisConcurrency:number`; capacity adds `concurrency:number` and `activeImages:number`. Optional UI status pool metadata preserves compatibility with earlier server responses.

- [x] Add failing config tests: unset=1, explicit4/8 valid, zero/negative/fraction/9 rejected. Add capacity/status tests for `2 of 4 image workers` and absent older metadata.
- [x] Run those tests; expected missing configuration/status failures.
- [x] Parse and pass the same limit to journal and coordinator; wire active-lease count into capacity. Compose defaults four with configurable eight CPUs/16 GiB/512 tasks. Update its contract check while keeping ports, volume, worker isolation and optional recognition inventory unchanged.
- [x] Document aggregate versus wall time, larger-pool sizing and the migration/old-runtime continuation requirement.
- [x] Run typechecks, focused server/UI tests and Compose config check; expected PASS. Commit this slice.

### Task 4: Native synthetic comparison and final verification

**Files:** new `scripts/check-analysis-concurrency.mjs`, acceptance record under `docs/manual-testing/`.

**Interfaces:** Standalone native acceptance creates its own synthetic archive/workspace, runs identical batches at one and four configured slots, records elapsed processing time and peak active attempts/native workers, verifies all terminal results, permissions, reservations/pins and stop proof, and removes disposable data.

- [x] Implement the acceptance harness as test code, without product pause points or private media. Exclude service startup/intake from the image-processing timer.
- [x] Run it against the updated API with a verified existing worker runtime in a disposable container; require real overlap and clean completion. Record observed ratio, not an assumed 4×. Keep failures and unperformed checks explicit.
- [x] Run all AGENTS checks and Compose config verification; expected PASS. Request one fresh whole-branch review, fix Important/Critical findings with regression tests, then commit and integrate under the operator's existing main-merge instruction.
- [x] Confirm the running deployment/archive were not changed. Record rollout and real-image throughput as pending unless separately performed.
