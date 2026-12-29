# GPU feasibility and Docker worker-setting repair — 2026-12-28

Outcome: GPU face-model execution is faster when warm, but this is not yet an end-to-end GPU pipeline. The immediate missing CPU speedup was a Docker environment propagation bug. The source fix passes tests and a real managed-service overlap check; production rollout remains pending.

Deployment follow-up: the operator has since redeployed the correction. The [read-only deployment review](2026-12-28-four-worker-deployment-review.md) confirms four active slots and approximately 48 observed image completions/minute. The measurements below retain their original experiment context; the [proposed investigation plan](../superpowers/plans/2026-12-28-gpu-investigation.md) defines the next work.

## Live deployment findings

The rebuilt `media-studio` service uses eight CPUs and 16 GiB RAM. Docker supplies `STUDIO_MEDIA_ANALYSIS_CONCURRENCY=4`, but the managed API reported one configured slot and one active image. `docker/systemd-entrypoint.sh` omitted the new setting from the environment file consumed by systemd. The previous direct-child synthetic comparison did not exercise that boundary.

The fix forwards the setting into `/run/studio-media.env`. A regression executes the actual environment writer, verifies the four-slot setting survives and checks that unrelated environment values remain excluded. The Docker acceptance command now checks the managed API's pool setting, including after recreation.

A disposable image reused the current application/runtime image and copied only the corrected entrypoint. With Compose-like read-only mounts, private data, eight CPUs, 16 GiB RAM and no GPU exposure, the actual systemd-managed service reported four slots and available stages. An adapted synthetic acceptance client connected directly to that managed service, without spawning a replacement API:

- Eight 1920×1080 synthetic images, crop plus exclusion analysis.
- 14.097 seconds from analysis admission through clean completion; 34.0 images/minute.
- Peak active image leases, native workers and native inference workers: **four each**.
- Every result complete/proposed; grants current, cgroups stopped/absent, no reservations, pins, cleanup intents or private artifacts left behind.
- Runtime fingerprint: `126c94e25a5eab4299d26f9b2d6024be242f6c7abbf18720e34c59dc8be2bc2a`.

This verifies the corrected managed startup path. It is not a controlled real-archive before/after comparison. No production configuration, worker, job or image was changed during the assessment.

A read-only sample of the latest 400 completed live workers averaged approximately 789 ms preparing an image, 2,481 ms in vision and 478 ms rasterizing. The active job was detection/masking. Recognition backfill was stopped, with zero embeddings and the optional SFace model unavailable (`model_missing`); the GPU measurements below do not enable or validate recognition.

## Hardware and face-model experiment

The host has an RTX 2080 Ti (11 GiB) and Quadro P4000 (8 GiB), NVIDIA driver 580.196.07 and CUDA 12.9. The experiment selected the RTX 2080 Ti. Other workloads and their memory allocations were retained.

An isolated temporary environment used ONNX Runtime GPU 1.23.2, NumPy 2.2.6 and cuDNN 9.10.2.21. Application dependency/runtime pins were unchanged. The existing YuNet model was copied from the installed runtime and checked against SHA-256 `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`.

The exported ONNX input is fixed at 640×640. A first 1280×736 input was rejected, so the reported experiment uses a seeded synthetic 640×640 tensor. It measures raw inference, including host transfers, and excludes image normalization, detection decoding/NMS, review, recognition and mask work. CPU execution uses one inference thread; CUDA memory allocation is bounded to one GiB, in addition to driver/runtime overhead.

| Measurement | CPU | CUDA |
| --- | --- | --- |
| Median of 20 warm runs | 24.17 ms | 2.91 ms |
| First import + library preload + session + inference sample | 251.86 ms | 4,028.93 ms |

The warm raw-model ratio was **8.3×**. Profiling recorded 1,272 CUDA convolution events; no CPU-only fallback was counted as GPU execution. CPU and GPU outputs agreed within `rtol=0.001, atol=0.001`, with maximum absolute difference about `5.13e-6` on this synthetic tensor. This does not establish real-face accuracy or threshold equivalence.

The first CUDA inference alone took 3,368.68 ms. Two additional fresh CUDA processes measured 4,140.28 and 3,947.77 ms for import/preload/session/first inference, with warm medians of 3.73 and 3.82 ms. They repeated the same CUDA convolution proof and output-parity check. Warm inference was about 6.3–8.3× faster than the measured CPU sample, but repeated process startup remained expensive in this configuration. These are hardware/runtime-specific observations, not a fixed startup cost for other implementations. The current per-image process lifecycle does not retain a loaded model between images; a production GPU candidate should measure both process startup and model reuse before choosing a worker design.

## Person detection and segmentation

Pinned MediaPipe 0.10.35 was tested in disposable GPU-enabled containers with the existing model assets. EGL logs identified `NVIDIA GeForce RTX 2080 Ti`, so these were hardware-backed attempts, not software-renderer measurements.

- Person detection initialized a GPU graph but failed inference with `ToTensorConverter: input data size does not match expected size`. This was reproduced alone with OpenCV/OpenBLAS/OMP thread limits, excluding contamination from later thread exhaustion.
- Segmentation failed GPU graph initialization with `Batch size mismatch, expected 1 but got 8`. This was reproduced separately with thread limits.
- The CPU paths ran successfully. Warm resident-model samples were approximately 109 ms for person detection and 353 ms for segmentation, excluding the application's Python resizing and mask policy.

The existing assets/runtime therefore need compatibility work before enabling these GPU delegates. These failures do not show that all MediaPipe versions or alternative model exports lack GPU support. Current package documentation must not be substituted for testing the pinned build. See the [pinned BaseOptions implementation](https://github.com/google-ai-edge/mediapipe/blob/v0.10.35/mediapipe/tasks/python/core/base_options.py), [OpenCV wheel packaging](https://github.com/opencv/opencv-python) and [ONNX Runtime CUDA requirements](https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html).

The GPU-injected container also failed the existing CPU worker-isolation capability probe. The CPU-only corrected image passed it. GPU access needs its own explicit worker policy and packaging validation; no probe or device restriction was weakened for this assessment.

## Where the remaining CPU time goes

Three synthetic 1280×720 passes through the current Python functions measured:

| Work | Observed time per pass |
| --- | --- |
| Face detection | 145–170 ms |
| Person detection, including model creation | 264–370 ms |
| Segmentation, including Python category-mask resizing | 1,076–1,085 ms |
| Python automatic-mask policy | 907–941 ms |
| Sum, before imports and protocol overhead | 2,435–2,531 ms |

These are exploratory function timings outside the production worker envelope, not a live batch benchmark. Resizing plus mask policy account for most measured work. Faster face inference alone cannot remove those loops. Vectorized CPU mask operations with pixel-for-pixel regression coverage are a lower-risk next performance candidate; they have not been implemented here.

## Recommendation and verification

1. Roll out the corrected Docker setting and verify `concurrency=4` through the managed API. Resume interrupted work with its existing runtime and budget records.
2. Measure/optimize the Python mask resizing and morphology while preserving exact pixels and image geometry.
3. If GPU work remains worthwhile, prototype model reuse on the RTX 2080 Ti, resolve the pinned person/segmentation compatibility failures, and validate outputs and lifecycle/permission isolation before production use.

Automated checks passed: 572 server tests, 144 UI tests, 17 Python tests, all three typechecks, lint, build and Compose configuration checks. An independent read-only review found no critical, important or minor issues in the bootstrap fix and its coverage. The broader one-GiB Docker persistence harness was updated but not rerun; the targeted corrected managed-service comparison above was run. Real-archive GPU throughput, eight-slot throughput, positive recognition accuracy and production GPU integration remain pending.
