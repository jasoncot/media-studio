# Studio import acceptance — 31 October 2026

Milestone 3 implements the [approved design](../superpowers/specs/2026-10-31-studio-media-import-design.md) and [ten-task plan](../superpowers/plans/2026-10-31-studio-media-import.md) merged locally into `main` on 1 November 2026. Checks below use disposable workspaces, synthetic images/archives and temporary credentials. No studio material, external image services or production workspace was used. Independent review, its regression fixes and local integration verification are recorded below.

## Performed

- Studio portable suite: **241/241**. Includes SQLite migration/rollback, source lease/admission/deletion races, quotas and filesystem failure recovery, complete/incomplete inventories, CRC/size, Unicode collisions and full case-fold data, frame bounds, revisions/replay, declaration conflicts, shared publication/withdrawal, exact 48-hour injected-clock retirement, and immediate metadata hiding.
- Studio typecheck, lint and build passed. Repository extension suite **3,590/3,590**, typecheck, lint and production build all passed. Existing metadata API test now expects the private media directory created by the composed subsystem.
- Actual Linux contained worker suite: 21/21. Verified real cgroup memory/swap/CPU/task controls, namespaces, read-only mounts and cleared environment; absent network/credentials/database, bounded tmpfs, native OOM and descendant termination. ZIP cases include ZIP64, CP437/Unicode extras, split/truncated archives, malformed directory bodies and per-entry continuation. Native decode includes JPEG/PNG/WebP corruption whose metadata remains readable, APNG/animated WebP rejection, exactly 67,108,864-byte JPEG and 64,000,000-pixel PNG acceptance. Full pixels were decoded and discarded.
- `node scripts/check-import.mjs`: pass in **12,443 ms**, observed peak API child RSS **89,300,992 bytes**. Two mixed batches each contained five entries: three static formats, one corrupt image and an explicit CSV baseline. Each imported three images and one manifest, with one image rejection. Eight contribution references shared four immutable blobs across different photographers. Baseline blanks remained unassigned; explicit review and acknowledgement replay passed. Withdrawal of one contribution preserved the other's four references; withdrawing the second removed the objects.
- Built-service rejection checks passed for unsafe paths, nested archive content and source rehash mismatch. Cancellation followed by restart retained cancelled state. Final cleanup had zero original/intake charges, no source files, no non-stopped worker journal rows and no running units in the synthetic studio namespace.
- The import harness uses a separate Node preload to park the unmodified API bundle immediately after real durable SQLite boundaries. SIGKILL/restart passed at staged candidate, validated candidate, promoted object/publication pin and final reference commit. The first three recovered interrupted, then resumed with unchanged entry IDs and one reference; the final commit recovered completed. Workers do not load the harness. This closes the task-6 deferral of actual process-kill acceptance.
- Source retirement was checked through the built service after advancing only a synthetic stopped database's retirement deadline, then restarting. Exact 172,800,000-ms policy boundaries and acknowledgement replay use the portable suite's injected clock; no claim of waiting 48 real hours is made.
- `node scripts/check-intake.mjs`: pass on the extended built service. Streamed **1,000,000,000 bytes**, interrupted/recovered at **33,554,473 bytes**, SHA-256 `e0f6c2dd89b00291310d4e773ad78381eb54df0ff91c64dec7fed8ce827b2539`; observed peak child RSS **155,267,072 bytes**, elapsed **37,666 ms**. Oversize rejection, durable offset/resume, declared hash, retained quota, absent download route and cancellation cleanup passed.

These local fixture measurements characterize this host/run, not studio throughput or model performance. API RSS excludes separately limited workers. Test harness fixtures and checkpoint instrumentation are outside product code.

## Runtime inventory

Host validation used Node 24.18.0 / Unicode 17.0 / ICU 78.3, cgroup v2, systemd 259.5 and bubblewrap 0.11.1. Dependency pins: yauzl 3.4.0 and csv-parse 7.0.3 (MIT), Sharp 0.35.5 (Apache-2.0), @types/yauzl 3.4.0 (MIT development). Existing @tus/server remains 2.4.6 (MIT). Linux native package @img/sharp-libvips-linux-x64 1.3.4 declares LGPL-3.0-or-later. Native component versions are also emitted in dist/workers/runtime.json and verified against decoder hello.

```json
{"aom":"3.15.1","archive":"3.8.9","cairo":"1.18.6","cgif":"0.5.4","exif":"0.6.26","expat":"2.8.5","ffi":"3.8.0","fontconfig":"2.18.3","freetype":"2.14.3","fribidi":"1.0.17","glib":"2.90.0","harfbuzz":"14.5.0","heif":"1.23.5","highway":"1.4.0","imagequant":"2.4.1","lcms":"2.19.1","mozjpeg":"0826579","pango":"1.58.2","pixman":"0.46.4","png":"1.6.58","proxy-libintl":"0.5","rsvg":"2.63.2","tiff":"4.7.2","uhdr":"2.0.2","vips":"8.18.7","webp":"1.6.0","xml2":"2.15.4","zlib-ng":"2.3.3","sharp":"0.35.5"}
```

Only JPEG/PNG/WebP file loaders are enabled by the decoder; presence in this native inventory does not enable other input formats. Keep dependency licenses/native component notices with any redistributed runtime; the installed libvips npm artifact does not include a standalone NOTICE file. Distribution packaging must collect component notices before redistribution. Unicode 17 CaseFolding.txt and LICENSE.txt (Unicode License V3) are vendored; data SHA-256 is `ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183`. The loader verifies that hash and Node Unicode version. Build embeds the same verified official text so a missing custom worker directory cannot break metadata-only startup.

## Remaining acceptance

Browser/Chrome and visual checks: **pending**, no browser UI is added. General studio intake, participant-purpose grants, contributor/staff roles, HTTPS/public hosting, backup/deletion-preserving restore and scheduled project-term expiry remain roadmap operating gates. No detection, scene model, mosaic generator, biometric implementation or external-site integration is included. Original retention is explicitly manual until contribution withdrawal.

The pre-existing headersTimeout=10-second setting is checked on Node's connection timer (default interval 30 seconds), so it is not an exact 10-second wall-clock cutoff; body deadlines remain explicitly enforced. Existing development-tool npm audit findings were not broadly upgraded as part of this milestone.

## Plan-to-design check

All design sections have implemented owners: journal/leases, contained protocol/launcher, ZIP inventory/policy/streaming, original reservations/publication/pins, full static decode, resumable coordinator/budgets, explicit declarations, report/review actions, withdrawal/retirement, and authenticated service composition. A small seventh migration adds a durable pre-upload withdrawal tombstone. Router settings validation receives the canonical path policy. Actual process kill checks were completed during service integration. The optional collection-grouping architecture boundary remains documentation only.

## Final independent review and fixes — 1 November 2026

One fresh reviewer evaluated the entire branch and reproduced two Important findings; no Critical or Minor findings were raised. Both were fixed in one pass with tests observed failing before each implementation change. No second review was dispatched.

1. Under-declared central-directory count/size could hide entries while claiming a complete inventory. The envelope now checks every fixed central header/variable-length span, exact record count and complete span through ZIP/ZIP64 end records. A related forged-offset variant also failed first; local entry spans now account for byte zero through the directory, accepting standard signed/unsigned 32/64-bit descriptors and rejecting unexplained prefixes/padding. Actual worker regressions fail for honest/forged directory sizes under both ZIP and ZIP64, and pass after the fix. Built-service cases reject both hidden-count variants with incomplete inventory and zero contribution references.
2. Recovery previously counted all time since attempt start, including a long outage after workers stopped. Confirmed stop now commits bounded execution accounting in the same transaction as stopped state. Recovery retains that durable elapsed value; uncertain surviving workers conservatively consume no more than the remaining enforced budget. Tests reproduced a 1,000-ms job becoming exhausted after two offline hours, then proved resumption preserves its budget; stop replay and potentially surviving workers are also covered.

Post-fix checks: **244/244 portable studio tests**, **29/29 contained worker tests**, studio typecheck/lint/build all pass. Built-service acceptance passed again with **14 synthetic contributions**, all four SIGKILL/restart boundaries and all four hidden-directory variants: **10,096 ms**, peak API RSS **89,731,072 bytes**, zero final charges or running worker units. Extension suite **3,590/3,590**, typecheck/lint/build all pass after the review fixes. The earlier 1 GB intake check remains applicable; these fixes do not change upload transfer code.

The reviewer explicitly set aside production roles/purpose grants, scheduled expiry/restore, browser/download UI, absent models/artwork, real throughput, hostile local path replacement, native-runtime redistribution and the documented pre-existing header timing. Those remain the stated pilot/operating boundaries rather than claims established by this review.


## Local main integration — 1 November 2026

The owner selected a local merge. Upstream main had advanced to 9066d13 while the studio work was in progress; origin/main and existing local commits were merged without conflicts (9c7bba0), followed by the reviewed studio branch (72526fa). The merged studio package is byte-for-byte unchanged from reviewed commit 9d1b2bb.

Merged verification passed: **4,046/4,046 extension tests**, **244/244 studio portable tests**, **29/29 contained-worker tests**. Root and studio typecheck, lint and production build also passed. The extension count includes the newly incorporated upstream tests. Existing browser/production acceptance boundaries above remain pending.
