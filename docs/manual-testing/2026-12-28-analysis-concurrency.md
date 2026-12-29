# CPU analysis concurrency acceptance — 2026-12-28

Outcome: native synthetic comparison passed. Production rollout and archive throughput remain pending.

The host has 40 logical CPUs and approximately 93 GiB RAM. A disposable Linux amd64 container had eight CPUs, 16 GiB RAM and 512 tasks, with the existing worker isolation controls. It used `studio-media:recognition-evaluation` (`sha256:29534dffdeb42c0db4e29c920c61e5037058aec1f0463c643e342fe164da7ac0`) as the verified runtime base and the newly built application bundle. No production data volume was attached.

`node scripts/check-analysis-concurrency.mjs` created a separate private workspace for each pool size, uploaded the same eight generated 1920×1080 PNGs and ran crop plus exclusion analysis. These are synthetic patterns containing no people. The timer covers analysis admission through clean completion; service startup, runtime probes, upload and import are excluded. Database sampling every 20 ms records concurrent leases and native workers. Final post-review results, without averaging or a real-image throughput claim:

| Pool size | Images | Processing time | Images/minute | Peak image leases | Peak native workers | Peak native inference | Charged worker time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 8 | 51.207 s | 9.4 | 1 | 1 | 1 | 50.191 s |
| 4 | 8 | 13.671 s | 35.1 | 4 | 4 | 4 | 52.384 s |

Observed wall-time speedup on the final corrected application: **3.75×**. The earlier comparison before the final review corrections measured 3.82× (53.685 s versus 14.037 s). Both runs used fingerprint `46227f4625a8dd597e67487578364521e7a6ad24f0306aa07e913f800fbb54df`. This compares the same native runtime; the controller protocol and per-worker resource limits are unchanged. Aggregate charged work stays similar while wall time falls.

Both final runs verified:

- Eight complete, proposed results, with no failed or incomplete images.
- Current generation/grant references for both purposes on every machine result.
- No exceeded pool size or aggregate budget allocation in sampled states.
- Every worker recorded stopped and every recorded cgroup absent or unpopulated.
- No active leases, cleanup intents, reservations, source pins, derived job/read pins or unpublished artifacts left behind.
- Graceful service shutdown and removal of the temporary workspaces.

The first harness upload exceeded the existing four-MiB PATCH limit and received 413; the harness now uses one-MiB chunks. The next comparison caught startup configuration revalidation dropping the new concurrency setting: the four-slot service reported one. A subprocess/HTTP regression reproduced that failure and passed after the service's configuration projection was fixed. Both batches above were rerun after that correction. A subsequent run-deletion race was reproduced and corrected with a separate real lifecycle regression: finishing a sibling can no longer erase the durable cleanup intent for a deleted superseded run.

`node scripts/check-recognition.mjs` also passed on the final application and verified the optional native recognition path: the synthetic false proposal produced one redetection abstention, no embedding, no repeated work, confirmed stopped workers and the original saved image basis preserved. Positive recognition accuracy remains pending.

Final automated checks passed after the lifecycle correction: server/UI/browser typechecks, lint, 571 server tests, 144 UI tests, 17 Python tests, build and Compose contract checks. The independent review found three important lifecycle issues. Gated regressions reproduced each before correction: permission expiry during cleanup now interrupts only its job; late recognition cannot save after abort or lease loss; deleted superseded files are cleaned per stopped attempt even when their job waits for space. All focused regressions and the full checks passed after correction. Merged locally into `main`; all 571 server tests passed again on the merged checkout. The live service remains on its existing image pending operator rollout. A deferred status issue can temporarily show a capacity-blocked job as processing with zero active images until the next external/timer wake (at most 60 seconds).

Pending operator checks:

- Rebuild/recreate the existing Compose service with its original project and volume. Preserve old runtimes for interrupted work; use **Restart remaining with current runtime** when fingerprints differ.
- Confirm Studio status reports four image slots and measure throughput on the authorized archive.
- Eight-slot native testing, GPU acceleration and positive face-matching accuracy are outside this synthetic CPU comparison.

The running `media-studio` Compose service and `media-studio_studio-data` volume were not changed during the concurrency implementation or benchmark. The earlier stale-container recovery repair is recorded separately in [the recovery check](2026-12-28-stale-container-recovery.md).
