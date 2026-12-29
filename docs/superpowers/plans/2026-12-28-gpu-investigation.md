# GPU Investigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce reproducible measurements and a go/no-go production proposal for GPU acceleration, without changing the live archive or shipping an unvalidated backend.

**Architecture:** Standalone measurement tools run against disposable, systemd-managed deployments. Pixel-exact CPU mask candidates and CPU/GPU model-reuse prototypes provide fair controls; compatibility, output quality, lifecycle and resource gates precede a separate production integration design.

**Tech Stack:** Node 24, Python 3.12.16, existing pinned OpenCV/NumPy/MediaPipe runtime, optional isolated CUDA/ONNX Runtime tooling, Docker/systemd/bubblewrap, existing journal/evaluation fixtures.

**Spec:** [GPU investigation design](../specs/2026-12-28-gpu-investigation-design.md).

**Status:** proposed, not executing. The user's requested deployment review and planning are complete; these unchecked tasks are future investigation work. No product GPU implementation or rollout is included in this plan.

## Global Constraints

- CPU remains the production default. Use synthetic/disposable workspaces; no production jobs, data, grants, saved reviews or policies change.
- Preserve immutable runtimes, fingerprints, image/retry accounting, 120-second image and one-hour aggregate job allowances, and current stage ceilings.
- Prototype on the RTX 2080 Ti selected by UUID; preserve other GPU users and the P4000. No global GPU reset.
- Initial worker envelope: one CPU, 2 GiB RAM, zero swap, 32 tasks, 64 MiB private tmpfs; no network, credentials, database or archive access.
- GPU prototype: one executing request, at most four admitted/pending requests, startup at most 30 seconds; recycle after 64 requests or ten minutes. CUDA allocator limit one GiB, with separately measured whole-process VRAM targeting at most two GiB. Do not call the allocator setting a hard total-VRAM quota.
- CPU masks must match exact bytes, validation and geometry. Keep models, libraries, source provenance and provider placement recorded; missing assets and unproven measurements are blocked, never passed.
- Qualification uses three 256-image cold-lifecycle trials (four consecutive 64-image chunks), including model startup, required recycling and shutdown identically for GPU and both CPU controls; setup/intake is excluded. Go requires at least 1.25× median throughput and p95 at most 10% worse than each control, plus non-vacuous output, lifecycle and device-policy gates. Warm results are diagnostic only.

## Review Focus

- A benchmark accidentally reaches the live service or compares different runtime/model/input revisions: refuse the run and preserve the archive (Task 1).
- Nearest-neighbor ties, border dilation or fractional boxes change a mask while aggregate counts look unchanged: byte-for-byte oracle tests must fail (Task 2).
- CUDA is listed but executes on CPU, or only the exported 640×640 shape works: profiling and actual-shape tests must block the GPU claim (Task 3).
- A request loses its lease after a result, or an old cancellation arrives after the resident worker starts another job: reject stale publication without killing unrelated work (Task 4).
- GPU completion/teardown is unproven, or a warmed GPU beats a cold CPU only because of model reuse: retain resources, block admission and reject the go decision (Tasks 4–5).

---

### Task 1: Reproducible managed-service baseline and report contract

**Files:** create `scripts/performance/measurements.py`, `scripts/performance/__init__.py`, `scripts/check-performance-investigation.mjs`, `python/tests/test_performance_measurements.py`; reuse `scripts/check-analysis-concurrency.mjs` fixture generation and `src/analysis/evaluationRunner.ts` measurements without changing production behavior.

**Interfaces:** `validate_trial(value: dict) -> dict` validates a versioned JSON record with `schema=1`, `variant`, `status` (`passed|blocked|failed`), `provenance`, `timingScope` (`cold-lifecycle|warm-diagnostic`), `imageCount`, `phaseTimingsMs`, `latencyMs`, `resources`, `providerEvidence`, `outputChecks`, `cleanupChecks` and `limitations`. `provenance` identifies source/image/runtime/model/driver/device and workload digests. `phaseTimingsMs` includes `coldLifecycleTotal` and named measured phases (missing is `null`, not zero); `latencyMs` contains all claim-to-clean-completion samples and computed p50/p95. `resources` contains measured CPU/RSS/VRAM peaks plus measurement completeness. `providerEvidence` records requested/observed providers, CUDA kernel counts or hardware EGL/delegate evidence. `outputChecks` contains per-role status, positive/negative fixture counts and numeric/pixel comparison results; `cleanupChecks` contains leases, workers, contexts, pins, reservations and intents. The driver emits records to a caller-owned private output directory; it creates its own deployment and never accepts a production submission/workspace as a target.

- [ ] Write `test_rejects_invalid_measurements`, `test_rejects_unproven_cuda_pass`, `test_rejects_dirty_completion` and `test_preserves_blocked_role` contracts rejecting nonfinite/negative timings, missing provenance, unsupported schema, an asserted CUDA pass with no CUDA kernel evidence, and a pass with failed cleanup. Allow an explicitly blocked role without inventing performance numbers.
- [ ] Run `python3 -m unittest discover -s python/tests -p test_performance_measurements.py`; expected RED until the validator exists, then GREEN after minimal implementation.
- [ ] Build the driver around a unique disposable Compose project and private volume. Verify project marker, studio ID, image digest, managed API concurrency and runtime/model fingerprints before mutations and between compared trials. Delete only resources the driver created. Refuse mismatches rather than selecting the live service implicitly.
- [ ] Add a private measurement adapter for startup, transfer, model creation/inference, mask resize, mask policy, publication and cleanup. Reuse existing native resources/timing fields; label unavailable measurements instead of replacing them with zero. Do not reinterpret current `segment` timing as pure inference.
- [ ] Run one technical smoke, then three 64-image four-slot CPU instrumentation batches with immutable fixtures (these are smoke baselines, not the 256-image qualification series). Expected: managed API reports four slots, real overlap, consistent provenance, terminal results, current grants and zero leftover workers/pins/reservations/intents. Save summarized results under `docs/manual-testing/`; no private records or fixtures in Git.
- [ ] Run standard Python tests and Compose config check; commit this measurement slice.

### Task 2: Pixel-exact mask acceleration candidate and stronger CPU control

**Files:** create `scripts/performance/mask_candidates.py`, `scripts/performance/tests/test_mask_candidates.py`, `scripts/performance/tests/scalar_mask_oracle.py`, `scripts/performance/stage_mask_variant.py`; leave production `python/studio_vision/{segmentation,mask_policy}.py` unchanged during this investigation.

**Interfaces:** candidate functions preserve `category_foreground(values, source_width, source_height, width, height) -> bytes` and `automatic_mask(raw, width, height, boxes) -> bytes`. `stage_mask_variant(source_root, output_root) -> dict` stages a new disposable runtime with recorded candidate/source digests; it never edits an installed runtime. The output uses Task 1's report contract with `variant=cpu-mask-candidate`.

- [ ] Write `test_category_sampling_matches_scalar`, `test_box_fill_and_dilation_match_scalar` and `test_validation_matches_scalar` against an independent test-only copy of the current scalar functions. Cover all classes 0–5, invalid class/length, one-pixel/odd/unequal sizes, integer-center ties, 1280-edge dimensions, empty/full/seeded masks, fractional boxes, edge boxes, invalid boxes and the exact margin formula. Require zero differing bytes, equal length and matching error behavior.
- [ ] Run those tests with the verified pinned Python runtime: `python -m unittest discover -s scripts/performance/tests -p test_mask_candidates.py`. Expected RED, then GREEN after NumPy index sampling and centered rectangular OpenCV dilation with constant-zero borders. Optional dependencies remain outside the base host environment; these tests must actually execute in that runtime to pass this task.
- [ ] Stage candidate code only in a private experimental source/runtime copy and regenerate its immutable manifest. Keep a provenance link to the baseline and candidate hashes. Do not patch the existing worker installation or add a production pause/benchmark hook.
- [ ] Run microbenchmarks and three managed 256-image cold-lifecycle batches with the qualification timing boundary; compare end-to-end results as well as function time. Expected: exact pixels, no model/geometry changes and all stop/accounting checks pass. A faster kernel with slower batch time is recorded as such.
- [ ] Run the standard suite plus candidate-runtime tests; commit the investigation tool and evidence. Production adoption, if justified, gets its own reviewed change after this plan.

### Task 3: GPU model and full-shape compatibility matrix

**Files:** create `scripts/performance/gpu_models.py`, `scripts/performance/tests/test_gpu_models.py`, `scripts/performance/gpu-runtime-candidates.json`; add a dedicated disposable GPU image recipe under `scripts/performance/`. Do not change production runtime pins or model locks.

**Interfaces:** `probe_model(role, backend, model_spec, shapes, output_dir) -> dict` returns Task 1's record, including exact provider/kernel evidence and blocked reasons. Roles are `face|person|segment|recognition`; initial backend candidates are CUDA-enabled OpenCV preserving existing wrappers and isolated ONNX Runtime GPU 1.23.2. SFace absence is a blocked recognition role.

- [ ] Add `test_rejects_cpu_fallback`, `test_rejects_unsupported_shapes` and `test_requires_positive_detector_evidence` that fail a purported GPU result with zero GPU kernels, output count/shape mismatch, excessive numeric drift, missing model digest and an unsupported image shape reported as passed. Run the fixture-only tests without a GPU; expected RED then GREEN for report/gate handling.
- [ ] Resolve immutable dependency/image/source digests before installing isolated candidate runtimes. Test the pinned models first. Reproduce person/segmentation failures separately with controlled thread counts, then vary one runtime/model property per experiment and record it.
- [ ] Test actual preprocessing shapes: landscape, portrait and 1280-edge images, alongside the 640×640 raw control. Preserve coordinate transforms and current normalization/NMS semantics. Do not replace full-resolution inputs with a resize just to satisfy ONNX's static shape.
- [ ] Verify actual selected-device execution with CUDA profiling or hardware EGL renderer plus applicable delegate evidence. Require raw parity at `rtol=0.001, atol=0.001`; require equal detector counts, paired IoU ≥0.99 and score differences ≤0.0001 on non-vacuous fixtures: at least eight distinct positive images per enabled detector with nonempty CPU reference detections matching annotations, plus eight negatives per role, actual portrait/landscape/edge/occlusion cases, face score/NMS boundaries (0.6/0.3), person score boundaries (0.25), and completeness/reason behavior at the 256-face/25-person caps. Missing positives block output qualification; equal empty outputs are insufficient. Boundary changes become failures to investigate.
- [ ] Run CPU/GPU cases in both new processes and reused model sessions, including first use and repeats. Record cold/warm costs, transfers, output decoding and memory. A replacement model or nonexact segmentation result remains blocked for production pending a separate quality decision.
- [ ] Run all fixture tests and explicit hardware trials; commit the matrix and summarized evidence, including failures. No compatible whole-pipeline backend is required to complete this investigation task honestly.

### Task 4: Bounded model-reuse and lifecycle feasibility prototype

**Files:** create `scripts/performance/gpu_prototype.py`, `scripts/performance/request_controller.ts`, `src/analysis/__tests__/gpuInvestigation.worker.test.ts`, `vitest.gpu-investigation.config.ts`; produce `docs/decisions/gpu-worker-feasibility.md`. Existing production runner, journal and protocol stay unchanged.

**Interfaces:** the prototype distinguishes physical worker identity from request identity. Every request contains `studioId, jobId, attemptId, entryId, requestId, runtimeFingerprint`, dimensions, byte count and payload digest. Admission allows at most four pending/active requests; the GPU executes one at a time. `requestState` distinguishes `queued|running|fenced|released|blocked`. Tests use real temporary journal/permission fixtures and an optional native GPU child; performance requires real GPU evidence.

- [ ] Add gated `rejectsForeignPayload`, `rejectsLateResultAfterLeaseEnd`, `oldCancellationPreservesCurrentRequest`, `uncertainStopRetainsOwnership` and `recyclingPreservesBudgets` tests for wrong identity/digest/oversized RGB, late results after cancel/revoke, cancellation of an old fenced request while another job runs, queue pressure, startup failure, lost acknowledgement, recycling, request-budget exhaustion and shutdown/recovery with uncertain stop. Require preserved sibling leases and retained resources when proof is absent. Expected RED before implementing the prototype controller.
- [ ] Implement only the isolated research protocol: one RGB payload bounded to `1280*1280*3` bytes, no archive/database access, startup ≤30 seconds, native resource envelope from the spec, recycle after 64 requests/ten minutes. Exercise CPU and GPU resident models with the same request protocol.
- [ ] Prove device-work completion with synchronization and per-request buffer release before publishing/releasing its input pin. Test the failure branch when that evidence is missing. A physical worker alive with cached weights is not an ordinary stopped per-attempt CPU run.
- [ ] Run `npm exec vitest run -- --config vitest.gpu-investigation.config.ts` in the disposable controlled environment. Expected: lifecycle scenarios pass, native provider/device/resource checks are measured, and unsupported GPU teardown/resource guarantees stay explicitly blocked. Do not weaken existing CPU probes or reset a GPU.
- [ ] Compare fresh-process, bounded-batch (only if independent ownership can be represented), resident CPU and resident GPU costs. Generate a concrete physical-worker/request storage and protocol decision, with cancellation/budget attribution and stop evidence. It is an input to a future production design, not a migration applied by this task.
- [ ] Commit prototype/evidence after focused and standard tests pass. Preserve the production CPU default and deployment.

### Task 5: Repeated end-to-end decision and possible implementation handoff

**Files:** create `scripts/performance/decision.py`, `python/tests/test_gpu_decision.py`, and a completion record under `docs/manual-testing/`; update this plan and its spec with outcomes.

**Interfaces:** `evaluate_candidate(trials: list[dict]) -> dict` emits `decision=go|no-go|blocked`, each gate's evidence and limitations. It consumes only validated Task 1 records and never changes runtime selection or matching policy.

- [ ] Write RED `test_blocks_missing_evidence`, `test_rejects_warm_only_win`, `test_compares_each_cpu_control` and `test_decision_threshold_boundaries` contracts rejecting mismatched provenance, absent optimized/resident CPU controls, missing hardware proof, failed lifecycle/output checks, insufficient repetitions, a warm-only qualification claim, fewer than 256 images, missing positive fixtures, throughput below 1.25× versus either CPU control and p95 regression above 10%. Distinguish blocked prerequisites from measured no-go; do not average failed runs into a pass.
- [ ] Implement the decision function and run `python3 -m unittest discover -s python/tests -p test_gpu_decision.py`; expected GREEN with literal pass/fail/boundary fixtures.
- [ ] Run three 256-image cold-lifecycle comparisons per viable candidate against optimized four-slot CPU and resident-CPU controls, alternating order. Each trial has four consecutive 64-image chunks, starts before model workers/warmup/admission, and ends after physical workers/device work and all per-image cleanup stop. Use the same mixed positive/negative evaluation workload and include all required recycling and shutdown identically. Record warm diagnostics separately and compute p95 over every image, including recycling-affected requests. If only synthetic-no-people data exists, mark qualification blocked. Private evaluation data needs current authorization and stays outside Git.
- [ ] Run all AGENTS checks, the targeted managed-container tests and explicit GPU tests. Expected: standard checks pass; hardware/quality limitations are listed rather than hidden. Request a fresh whole-investigation review and fix important findings before committing the decision.
- [ ] Publish one of two outcomes: a measured no-go/blocked report with independently useful CPU findings, or a production GPU proposal. Neither outcome automatically deploys changes.

## Conditional production implementation roadmap

These are separately scoped follow-up plans, written only after investigation supplies the required decisions:

1. **Optional runtime and output validation:** pin a compatible backend/model/pre/postprocessing combination; provision an immutable optional GPU runtime; validate representative outputs and matching-policy implications. Restore CPU SFace availability separately if recognition evaluation is needed.
2. **Runner and lifecycle:** define exact schema migrations, typed physical-worker/request identities, protocol, fencing/teardown evidence, budget reservations, current-lease checks and recovery. Do not overload existing CPU stop records or silently switch backend mid-job.
3. **Managed packaging and opt-in operation:** expose one GPU by UUID, keep CPU probes intact, carry every selected setting through Compose → entrypoint → systemd → service, and report device/backend/capacity/blocked reasons in status. Validate the actual managed service, not a replacement child process.
4. **Rollout and rollback:** start with disposable/synthetic acceptance, then an explicitly approved limited archive run. Compare against the recorded CPU baseline, preserve old runtimes and immutable reviews, and prove pause/rollback without duplicate publication, lost accounting or unintended identity updates.

No production implementation should start from this roadmap alone. Its follow-up plan must be executable from the selected runtime, protocol and quality decisions; unresolved gates cannot be filled with assumptions.
