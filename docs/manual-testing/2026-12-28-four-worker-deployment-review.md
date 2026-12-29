# Four-worker deployment review — 2026-12-28

Outcome: the operator's redeployment is healthy and the managed service is using four image slots. This was a read-only review; no jobs, images, settings or containers were changed.

- Compose project: `media-studio`; CPU ceiling eight, memory ceiling 16 GiB.
- Health: healthy; analysis capacity HTTP 200 and `availability.ready=true`.
- Managed API: `concurrency=4`, `activeImages=4`, one processing analysis run and no queued runs.
- Prepare, face, person, segmentation and render capabilities: all available.
- Container sample: 438.96% CPU and approximately 970 MiB RAM. This is a snapshot, not a sustained resource benchmark.
- Registry: zero attempt-cleanup intents. Native stages overlapped; the instantaneous snapshot found two vision stages and one raster stage while another image was between stages.
- A 30.039-second observation counted 24 newly completed images: **47.9 images/minute**. Four leases were active at both endpoints, with zero cleanup intents at the end. This is observed archive throughput, not a matched before/after speedup claim.
- The latest 400 stopped-worker sample averaged prepare 958 ms, vision 2,684 ms and raster 654 ms; it includes stage overhead and is not a model-only timing.
- Five historical analysis runs were interrupted; four had continuation children. No historical run was retried or altered during this review.
- Recognition backfill remained stopped, with zero embeddings and SFace unavailable (`model_missing`). Four-worker detection/masking does not provision or enable identity matching.
- Current runtime fingerprint: `4660c4271550f82103ead057913f9a22f132ae643f71594091aefafc3073ae7e`.

The [GPU feasibility measurements](2026-12-28-gpu-feasibility.md) remain exploratory. The [proposed staged investigation](../superpowers/plans/2026-12-28-gpu-investigation.md) defines the next measurements and the gates before any production GPU integration.
