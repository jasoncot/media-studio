# GPU investigation and conditional implementation design

Status: proposed engineering design for review. The operator requested planning after redeployment; this document does not authorize production GPU rollout or claim that a backend is production-ready.

## Intent and current evidence

Reduce time to finish the archive while preserving saved reviews, image geometry, current permissions, independent image ownership and interrupted-job recovery. The redeployed managed service now has four active slots and observed 47.9 image completions/minute over 30 seconds. See [deployment review](../../manual-testing/2026-12-28-four-worker-deployment-review.md).

The prior [GPU assessment](../../manual-testing/2026-12-28-gpu-feasibility.md) demonstrated 6.3–8.3× faster warm **raw 640×640 YuNet inference**, but about four seconds of fresh CUDA process startup. This does not measure full-resolution detection or end-to-end archive throughput. Existing MediaPipe person and segmentation assets failed GPU execution. Much measured Python work was category-mask resizing and mask morphology.

SFace is missing from the current deployment and recognition backfill is stopped. Recognition-runtime availability, automatic matching policy approval and GPU acceleration are separate milestones. Do not silently provision models, start matching or carry an old matching policy over to a new backend.

## Approaches and proposed order

1. **Fresh GPU process for every current stage.** Closest to present stop/ownership boundaries, but measured initialization can exceed the work saved. Retain as an experiment/control; it is not the preferred production architecture.
2. **Bounded multi-image GPU batch in one short-lived process.** Amortizes initialization while retaining process termination, but needs new batch ownership, budget attribution and cancellation behavior. It is a candidate if it satisfies all independent-image guarantees; a shared process must not make an unrelated image's completion/failure unsafe.
3. **Resident GPU model worker.** Best warm-inference potential; requires explicit request ownership, device-work completion proof, resource accounting and a new worker protocol. This is the leading GPU research candidate, not an approved implementation.

Proposed sequence: establish reproducible managed-service measurements; investigate exact-output CPU mask acceleration as the comparison baseline; resolve GPU model/runtime compatibility; compare fresh, bounded-batch and resident execution; make a measured go/no-go decision. Include resident CPU models as a control so a model-caching gain is not attributed to the GPU. GPU compatibility research need not wait for CPU optimization to ship. Engineering owns the implementation details within these constraints; no user preference for a GPU architecture is assumed.

## Investigation boundaries

- CPU remains the production default. Do not change the existing Compose project, production data volume, jobs, reviews, identity assignments or automation policies during investigation.
- Use disposable workspaces and synthetic fixtures. A private representative corpus may be used only through existing evaluation authorization, current purpose permits and operator-approved labels; never commit media, model installations, databases or embeddings.
- Preserve the existing immutable runtimes. Never rewrite fingerprints, retry allowances or charged budgets to make old work run on a new backend.
- Start with the RTX 2080 Ti selected by UUID. Do not reset a GPU, stop another application or allocate the Quadro P4000 implicitly.
- Initial GPU prototype: one request executing at a time, at most four admitted/pending image requests including the active one, 30-second startup deadline, and process recycling after 64 requests or ten minutes, whichever comes first. Waiting for admission is measured separately from execution.
- Initial native process limits remain one CPU, 2 GiB RAM, zero swap, 32 tasks and 64 MiB private tmpfs; no network, credentials, database, archive directory or arbitrary filesystem access. If a candidate cannot run inside those limits, report the failed gate and propose an explicit revision rather than silently raising them.
- Set the CUDA allocator limit to one GiB and measure process-wide GPU memory separately, targeting no more than two GiB including context overhead. An allocator setting is not a hard process-wide VRAM quota. Record unsupported accounting/enforcement as a limitation and keep the production gate closed until its resource policy is accepted.
- Existing CPU worker probes continue denying GPU access. A GPU candidate needs its own positive proof of the selected device and negative proof for other devices/private resources. Do not disable the CPU probe to make a GPU container pass.

The prototype limits above, a 25% throughput threshold, qualification workload sizes, fixture minimums and numerical comparison tolerances below are proposed engineering calls for review, not prior operator decisions.

## Required measurements

Record source revision, runtime/model digests, driver/GPU identity, configured pool size, input dimensions, provider placement and input generation seed. Separate process/import/context/model initialization, transfer, inference, output decoding/NMS, category-mask resizing, morphology, rasterization, publication and cleanup. Existing `timingsMs.segment` includes Python resizing and is not a pure model-inference measurement.

Initial instrumentation smoke tests may use 64 synthetic images. Performance qualification uses three 256-image trials per candidate, each containing four consecutive 64-image chunks under the same four-slot admission policy. This includes multiple GPU recycling boundaries and a complete 64-request-per-worker resident-CPU cycle. Use the same mixed positive/negative evaluation workload for all qualified candidates; synthetic-no-people batches alone are technical smoke results.

The controlling throughput series is **cold lifecycle**, not the warm diagnostic. Stage/import the dataset and start the API first; prove all trial-owned model-worker processes/contexts are absent. Start the timer before any model-worker startup, model warmup or image admission. Stop it only after all 256 image results and per-image cleanup are committed and trial-owned physical workers/device work are confirmed stopped. Include startup, required recycling and shutdown for GPU and both CPU controls identically; setup/intake and unrelated service startup are excluded. Do not clear global driver/disk caches or disrupt other GPU users; record cache limitations.

Alternate candidate/control order. Report diagnostic warm throughput separately, plus cold lifecycle throughput, all-image claim-to-clean-completion p50/p95 (including requests affected by recycling), CPU/RSS/VRAM peaks, actual overlap and incomplete measurements. A warm-only speedup cannot pass the go gate. Optional eight-slot CPU controls run only in a separate appropriately sized disposable container.

## Pixel-exact CPU comparison

Preserve `segmentation.category_foreground(values, source_width, source_height, width, height)` and `mask_policy.automatic_mask(raw, width, height, boxes)` signatures, validation and bytes output. Candidate implementations use NumPy index arrays for the current integer center-sampling rule and rectangular OpenCV dilation with an explicit zero border and centered anchor. They must preserve floor/ceil box filling and `max(2, ceil(0.01 * max(width,height)))` margins.

Require zero differing output bytes against a test-only copy of the present scalar implementation. Cover tiny/odd dimensions, unequal source/destination sizes, 1280-edge inputs, all category classes, invalid lengths/classes, empty/full masks, fractional/edge boxes, invalid boxes and seeded random masks. Keep this optimization independently reviewable; do not bundle model or confidence-threshold changes with it.

## GPU compatibility and output gates

- Compare CUDA-enabled OpenCV preserving the current YuNet/SFace wrappers with ONNX Runtime GPU 1.23.2 as an investigation control. Keep optional libraries in disposable runtimes, with recorded versions/digests and licenses.
- Test the actual supported image/preprocessing shapes, including landscape, portrait and 1280-edge inputs. The current exported ONNX graph is fixed at 640×640; silently resizing all inputs or changing geometry is not an acceptable workaround.
- For person and segmentation, reproduce the pinned failures first, then change one runtime/model variable at a time. Record a compatible candidate or a blocked result. A replacement model requires separate quality validation; no guessed export, changed normalization or unrecorded model substitution enters production.
- Raw tensor comparisons begin at `rtol=0.001, atol=0.001`. Full detector comparisons require equal region counts, paired-box IoU at least 0.99 and score difference at most 0.0001 on technical fixtures. Missing/extra detections or threshold/NMS boundary changes are failures to investigate, not silently accepted drift.
- Detector parity requires at least eight distinct positive fixture images per enabled detector role with nonempty CPU reference detections matching annotated positives, and eight known negative images per role. Use existing licensed fixtures or an explicitly authorized private evaluation set; missing positive fixtures block the output gate. Include portrait/landscape, small/edge/partially occluded subjects and standalone boundary fixtures around YuNet's 0.6 score/0.3 NMS thresholds and the person detector's 0.25 score threshold. Equal empty results on synthetic patterns do not pass this gate. These minimums establish non-vacuous technical coverage, not population accuracy.
- Preserve completeness/reason codes and existing output caps, including 256 face proposals and the person detector's 25-result incomplete/native-limit behavior. A changed backend cap requires an explicit quality decision, not a silently complete result.
- Mask-only CPU optimizations require exact bytes. GPU segmentation differences require quality evaluation and an explicitly reviewed model/backend decision; do not relax the CPU exactness rule.
- SFace tests are optional until the pinned asset is available in the disposable runtime. Missing assets are **blocked**, not passed. No claim about positive recognition accuracy follows from a no-face abstention or a random-tensor test. A new backend needs a recorded policy-validation decision before automatic identity/group updates.

## Worker-lifecycle feasibility gate

The current protocol/run identity and physical systemd unit belong to one attempt. A resident worker cannot be represented as several ordinary stopped CPU worker rows while its physical process continues running. Investigate two distinct records: physical worker lifecycle and per-image request ownership/budget lifecycle. Produce a concrete protocol and migration decision before writing a production backend.

Every request must carry immutable studio/job/attempt/entry/request/runtime identity. Transfer only one validated RGB payload at a time, bounded to `1280 * 1280 * 3` bytes, using an authorized retained input pin; the worker must not gain access to the archive. Authorization and lease checks apply before transfer, at result receipt and immediately before publication/embedding writes.

A completed logical request requires GPU stream synchronization, bounded output validation and release/clearing of per-image buffers before ownership is released. Model weights may remain cached. Acknowledging a protocol result alone is not proof that GPU work stopped.

Cancellation, revocation, process crash, lost acknowledgements and shutdown must invalidate affected leases before awaits and prevent late publication. Completed requests must not cause cancellation of a later request from another job. If active device work must be stopped, terminate only that physical worker and establish supported device-context completion/teardown evidence. Empty CPU cgroups alone are insufficient GPU stop proof. If proof is uncertain, retain affected pins/reservations, block further admission and report the failure; do not start a duplicate CPU fallback or reset the GPU globally.

Keep 120-second image and one-hour aggregate job allowances, existing stage ceilings and retry semantics. Queued/active allocations must not overspend the aggregate allowance. A new backend is fixed in the job's runtime identity; no silent CPU/GPU switching within a running job. Any explicit backend change must use auditable new-run semantics after confirmed stop, preserving saved results and prior accounting history.

## Go/no-go and possible implementation

A GPU production proposal proceeds only if all of the following hold:

1. Selected workload models and actual input shapes execute on the intended device; missing optional roles stay explicitly blocked.
2. Output/quality gates pass for every proposed role, and automation policy implications are recorded.
3. Across the three 256-image cold-lifecycle trials, the candidate delivers at least 1.25× median throughput versus **each** optimized four-slot CPU and resident-model CPU control. The p95 across all image claim-to-clean-completion samples, including recycling, is no more than 10% worse than either control. Startup/recycling/shutdown count identically. Warm-only gains cannot qualify; missing CPU controls or suitable mixed evaluation fixtures leave this gate blocked.
4. Admission, memory/device controls, permission loss, cancellation, crash recovery and device stop proof pass, with no leaked pins, reservations or image buffers and no disruption to other GPU users.

If the gates pass, write a separate production design and implementation plan covering: versioned optional GPU runtime; physical-worker/request journal and protocol; GPU runner integrated with existing per-image budgets and lifecycle; managed Docker device selection and startup propagation; status/diagnostics; output/policy validation; opt-in rollout and rollback. CPU default and existing archive/review data remain intact. That later plan must settle exact storage migrations and interfaces from the investigation evidence.

If the gates fail, publish the measured blockers and ship only independently validated CPU improvements after review. No promised GPU speedup or production date is implied by this investigation.
