# Aggregate analysis budget and continuation — 2026-12-28

Incident: the operator saw analysis stop after the four-worker redeployment and asked whether the agent stopped it.

The production container was unchanged from the read-only deployment review, healthy, with zero restarts. No agent service stop/restart, GPU deployment or configuration change caused this interruption. The latest run reached exactly 3,600,000 ms of aggregate charged worker time in approximately 17 minutes of wall time. Four workers consume the shared hour concurrently; the limit was not increased or reset.

The recorded job reason was `analysis_isolation_unavailable`, not `analysis_budget_exhausted`. Its final raster allocation was 194 ms, shorter than its observed startup/stop span. The coordinator retained a deferred per-image error ahead of the now-exhausted job budget. Since the batch page automatically continues only runs reported as budget-exhausted, that misleading reason can block automatic continuation even when the page is open. A closed batch page does not perform automatic continuation at all.

At diagnosis, the run had 817 complete images, two failed images and 16,072 queued images. All workers were stopped, cleanup was complete and the runtime still matched. Using the normal authenticated, idempotent `Continue analysis` API created one child containing only the 16,072 unfinished images. The 817 completed items and all saved crop/exclusion review counts were checked before and after and remained unchanged. The two failed items (`analysis_io_failed`) were retained on the parent; they were not silently retried. There were no direct database writes or service restarts.

The continuation returned to four active images. A follow-up showed 217 newly proposed images and zero failures in the child. This is recovery evidence, not a throughput comparison.

Permanent source correction: when the coordinator has drained a job, runtime mismatch and actual aggregate-budget exhaustion take precedence over an earlier deferred stage error. Per-image error history remains intact. Cancellation, permission loss and failed cleanup retain their existing separate paths. This preserves the budget and gives the existing page's auto-continuation logic its expected reason.

Four gated regressions reproduced the wrong reason before correction: isolation/worker-exit/I/O errors at the final tiny allocation, plus a deferred transient failure followed by a sibling spending the remaining budget. They now pass, including safe continuation without reprocessing completed images. Test scheduling uses actual admission order, independent of randomly generated entry IDs.

Verification after correction: 576 server tests, 144 UI tests, 17 Python tests, all three typechecks, lint and build passed. The existing UI auto-continuation test also passed. An independent read-only review found no critical, important or minor issues. This source correction is separate from the already performed live continuation; the running image has not been replaced with it during this recovery. Deploy the corrected application to make the reason correction effective for future runs, and keep the batch analysis page open if relying on its automatic continuation.


## Redeployment verification — 2026-12-28 (2026-12-29 UTC)

After the operator reported redeployment complete, read-only checks confirmed the existing `media-studio` Compose service was healthy with zero restarts and still used `media-studio_studio-data`. The compiled application in the running container contains the corrected precedence: runtime mismatch, then exhausted aggregate budget, then a deferred per-image error.

The capacity API returned HTTP 200, four configured slots, four active images, all five analysis stages available and no pending cleanup. The newest continuation was already processing with a fingerprint matching the deployed runtime, so no retry, continuation, service restart or database write was needed. Its completed/proposed count increased from 154 to 187 during verification, with zero failed or incomplete images. This is progress evidence, not a controlled performance comparison.

Pending: observe a complete live aggregate-budget boundary with the batch analysis page open to confirm its automatic continuation. The page must remain open for that client-side action; this check did not exhaust the budget or manually alter it. GPU acceleration remains a proposed investigation and is not part of this deployment.
