# Studio detection implementation decisions

These are the engineering rulings made while implementing the approved detection/review plan, in ledger order. They preserve the contributed-collection/purpose boundary. All were covered by the task evidence in the [acceptance record](2026-11-01-studio-detection-review.md). Costs describe the failure or operational consequence if a decision proves unsuitable; they are not claims that those failures occurred.

| # | Decision and reason | Cost if wrong |
| --- | --- | --- |
| 1 | Use the existing isolated feature branch in the authorized checkout; the attached managed worktree was unrelated and outside writable roots. | Concurrent unrelated edits would require stopping and preserving them. |
| 2 | Implement retained/derived storage while Python headers were pending; storage did not depend on models. | Native acceptance could be delayed, and still had to pass before completion. |
| 3 | Add a synchronous SQL-only publication callback so file references and prepared/machine/review metadata share one transaction. | Nested/async callbacks could break atomicity; invalid callbacks fail and files remain charged for recovery. |
| 4 | Keep internal artifact IDs separate from public purpose/generation-scoped media references. | Incorrect consumers could select an ineligible reference; reports/streams must reject it. |
| 5 | Add native-input pins for RGB/older masks, separate from HTTP read pins. | A surviving worker keeps files/charges pinned until confirmed stopped and reconciled. |
| 6 | Use a private hash-pinned Ubuntu26.04 build sysroot after the approved system install required unavailable interactive authentication. | Host-specific portability and absolute-prefix requirements; reprovision rather than substitute unverified libraries. |
| 7 | Expose opaque source/derived pin IDs to the launcher and own worker start/stop inside the pin callback. | Returning before stop proof could violate file lifetime; unconfirmed stops deliberately retain pins/charges. |
| 8 | Permit only explicitly optional inference mask output for incomplete segmentation; required outputs still fail closed. | An incorrect completeness projection could misstate mask availability; incomplete results must never be ready empty masks. |
| 9 | Add immutable private GLES/EGL loader packages required by the CPU MediaPipe wheel. | Ubuntu-specific native compatibility; no GPU/driver/device access is enabled as a fallback. |
| 10 | Persist explicit crop-to-artifact bindings in migration11 instead of relying on output order. | Missing/inconsistent bindings fail publication; wrong mappings could otherwise attach a profile label to another crop. |
| 11 | Explicit adoption of a new prepared/run basis starts from that save's explicit crop changes. | Reviewers must explicitly resubmit corrections they want carried forward; old saved revisions remain pinned. |
| 12 | Allow authenticated local operator clients without Origin, while rejecting supplied cross-origin Origin and browser cross-site mutations. | Loopback Host/header-auth validation remains essential to protect against browser-origin abuse. |
| 13 | Save only changed crop rows, batching at most32 changes through successive revisions. | A network failure between batches can leave earlier revisions saved and later edits unsaved; conflicts must preserve local edits. |
| 14 | Make the derived router own its stream registry, with exact-generation abort. | A wrong owner/generation could leave an old stream open or interrupt a new grant's stream. |
| 15 | Suppress timers/internal coordinator wakeups during combined import/analysis recovery. | A bypass could start work before reconciliation; the service must finish recovery before listening. |
| 16 | Commit superseded-run reference removal and an immutable pending receipt before asynchronous unlink. | The original receipt can still say cleanup pending after cleanup succeeds; failed cleanup remains charged/retryable. |
| 17 | Privately stage a hash-pinned patched PCRE library for the one audited old host dependency generation. | Loader incompatibility leaves processing unavailable; arbitrary host drift is never silently accepted. |
| 18 | Run evaluation offline with the sole database writer lock and refuse active/dirty workspaces. | Evaluation needs a maintenance window and prior recovery/cancellation. |
| 19 | Allow one identity-validated evaluation-only terminal release so resource counters are measured before worker exit. | A release failure times out/retains stop ownership within native deadlines; ordinary workers never gain that command path. |

Final review added these two explicit rulings:

| # | Decision and reason | Cost if wrong |
| --- | --- | --- |
| 20 | Keep representative studio accuracy/coverage/operating rollout gated; technical fixtures are not a studio validation split. | Detector/mask coverage may be unsuitable; general rollout stays pending. |
| 21 | Keep matching, embeddings, identity inference and external collection outside this milestone, as approved. | Automatic identity grouping is not provided and needs a separate authorized design. |

The seven Important review findings were fixed with RED→GREEN regressions and the final suites. Deferred Minor items are the separate image-level profile filter and independent overlay toggles/immediate crop-draft preview/crop undo; details are in the acceptance record. Background comparisons, artwork/export and identity matching remain outside this branch.
