# Studio detection and region review acceptance

Milestone 4 implementation is in progress. This record separates performed checks from pending native processing, browser and quality acceptance.

## Runtime provisioning — performed 2 November 2026

- Ubuntu 26.04 x86_64; C compiler `cc (Ubuntu 15.2.0-16ubuntu1) 15.2.0`.
- Built the SHA-verified CPython 3.12.16 source in a dedicated private prefix. Host Python 3.14 remains unchanged.
- The owner approved build-header installation. Noninteractive sudo required authentication, so thirteen signed-index/hash-verified dev/runtime archives were privately extracted instead. Exact artifact URLs, versions and hashes are committed in `studio-media-server/runtime/build-deps.lock.json`; no system packages were installed.
- Corrected Autoconf include-path handling for the private multiarch OpenSSL headers. Serial bytecode compilation avoids the observed UNIX-socket path-length limit in this long checkout.
- Resolved and installed nineteen application wheels with a complete hash lock, including MediaPipe 0.10.35, opencv-contrib-python 4.12.0.88 and NumPy 2.2.6. `pip check` reported no broken requirements. Exactly one OpenCV distribution owns `cv2`; its imported native version is 4.12.0.
- Downloaded and SHA-verified all four pinned model assets. Preserved YuNet's license, MediaPipe model cards and EfficientDet publisher evidence. The exact person-model label map begins with `person` at index 0.
- `npm run runtime:analysis:verify` passed: 13,829 installed files (810,998,555 bytes), 22,291,007 model bytes and 20 host shared-library records. These byte totals exclude the manifest, setup log and directory overhead. Compiler/wheel build caches were removed before publication.
- Initial runtime inventory fingerprint: `430d0f60e77662a6ff05671448aaeeee9be2769dd0a84a3cfbb0e876da66651a`. Later explicit worker-package staging will produce a new fingerprint.
- Native loader paths remain inside the hashed private prefix. Native workers must mount that prefix at its configured absolute path and use the verified loader search path. This private package fallback targets Ubuntu 26.04; other supported hosts require their own suitable build prerequisites.

This initial check verified installation, artifact integrity and OpenCV module loading. Actual contained model execution is recorded below; representative quality, throughput and peak-memory measurements remain pending.

## Portable service checks — performed

- Purpose grants, expiry, revocation/regrant and action-key isolation: tests passed before the task 1 commit.
- Retained original reads after ZIP retirement, source/derived read and native-input pins, partial-purpose cleanup, shared-disk admission, short writes, ENOSPC, fsync/unlink failure and promotion-before-reference recovery: tested with real temporary files and SQLite. The final task 3 gate passed 22/22 dedicated tests.
- All eight EXIF coordinate transforms, zoom/mirror/letterbox mappings, exact crop rounding, bounded draft chunks, replay conflicts, expiry/regrant, missing chunks and stale review revisions: tested.
- Full studio suite: 348/348 tests passed, zero pending. Typecheck, lint and build passed. Process/socket tests ran with loopback access outside the filesystem sandbox.

## Analysis containment — performed 2 November 2026

- Node and Python probes ran inside actual Linux namespaces with verified 2-GiB memory, zero swap, one CPU, 32-task and 64-MiB tmpfs limits. Inputs, model files and runtime were read-only; existing private database reads, host TCP connectivity and GPU devices were denied. Filling tmpfs produced ENOSPC.
- Five native analysis tests passed, including observed `memory.events` OOM-kill enforcement, stderr overflow termination and API-client death with descendant cleanup. Stop proof checks both cgroup emptiness and final unit state.
- All 29 existing native import-worker tests passed after the shared containment helper extraction.
- Cross-language UTF-8 framing fixture and malformed/bounded protocol checks passed (six Node framing tests, five Python tests); six analysis journal tests passed. Explicit build/staging creates immutable worker version directories and atomically switches the verified runtime inventory.

## Contained derivatives — performed 2 November 2026

- Full native analysis sweep passed15/15: all eight EXIF orientations with exact red-interior/yellow-corner pixels, white alpha compositing, private metadata removal, canonical manual PNG mask, corrupt-source rejection and the five containment regressions. A later separate large-crop check passed1/1:640x320 source geometry retained while the crop output is512x256 and within512KiB. No upscaling or original-hash changes were observed.
- Shared Node worker hello now always includes runtime/version fields; actual startup validation caught the missing field before image processing.
- Canonical raster tests cover non-square source/grid mapping, square automatic dilation with margin13 at1280, ordered restores, round brushes, even-odd polygons, binary pixels and the32,000,000-work limit. Parent boundary tests verify bounded edit batches and confirmed stop before return on success, stage failure and unexpected output.
- Full portable studio suite348/348,0pending; typecheck, lint and build passed. Native image decoding/encoding ran inside the verified boundary; fixture construction/result inspection used synthetic coloured/transparent images in the test process.

## Pinned model execution — performed 2 November 2026

- Real YuNet/OpenCV CPU execution passed on non-square257x129 zero RGB and detected a face in the licensed512x512 NASA technical fixture. Real EfficientDet-Lite0 and SelfieMulticlass CPU execution passed on256x128 zero RGB and that positive fixture. Returned scores/geometry were finite; exclusion masks had the exact analysis-grid size and binary pixels. These technical inputs do not measure studio recall.
- CPU delegate, OpenCV threads=1 and OpenCL disabled were verified in the worker hello along with exact package versions. Crop-only execution loaded only YuNet and produced neither person proposals nor mask work.
- Initial actual MediaPipe loading failed for missing GLESv2/EGL dispatch libraries. The failure returned incomplete results without a mask. Two signed-index/SHA-pinned Ubuntu26.04 packages were then staged in an immutable private extension; no system install, graphics driver or GPU device was added. Exact pins/notices are in vision-native.lock.json and the private inventory. Fresh provisioning now rejects unresolved ELF dependencies.
- Runtime inventory verification passed with13,878 files and two private native-library directories; fingerprint `88ec2e0984fd0ffad3ff1032227e1d37317a15430292cf54e66ee33c9af2150e`. Worker source package: `88183e28514d15fc1ddb9b181144eab6aad5261fe5709cd4fc29559f5e6cec06`.
- Eleven pure Python protocol/result tests passed without unconfined inference. Tests pin the25-total native person cap before filtering, categories1–5, non-square nearest-neighbour mapping and failure/incomplete semantics. Shared Python/Node mask vectors match encoded bytes and SHA-256, including fractional boxes and margin13.
- Complete native analysis suite19/19, existing native import suite29/29, portable studio suite348/348 with0pending; typecheck/lint/build passed. Representative studio benchmarking, API/browser integration and process recovery acceptance remain pending.

## Scheduling and render publication — performed 3 November 2026

- Controlled worker-boundary tests used real SQLite and original/derived files. Verified one active analysis/render lane and four queued jobs, waiting-capacity ordering, exact crop-only/manual stages, neutral preview publication before inference failure, PNG-before-machine publication and late combined-output rejection after partial revocation.
- Recovery preserved1000ms of stopped execution across a two-hour outage and conservatively bounded a possibly surviving prepare worker to25000ms. An unconfirmed stop retained its reservation and disabled processing. Actual API process death/restart remains a separate pending acceptance check.
- A real budget checkpoint exhausted the batch at3600000ms; continuation selected only the unfinished entry and preserved an existing review, machine/prepared IDs and the two-retry allowance. Explicit retry did not replenish automatic retries or adopt a changed runtime. Existing admission keys replayed their original fingerprint after model availability changed.
- Manual renders used their separate stage budget after automatic image-budget exhaustion. Explicit crop-to-artifact bindings are persisted in migration11; reversed file order in the controlled boundary did not determine crop labels. Actual native crop binding regression passed after its initial failure.
- Stale renders could not publish against a newer desired review. Full render queues left saved geometry/key untouched, failed renders could be readmitted, and effective masks remained attached to their explicit original machine basis. Cancellation invalidated attempts before waits; cleanup held the lane until settled, retained failed-deletion charges and reported cancelled/pending cleanup without keeping a stopped job active.
- Full portable studio suite348/348,0pending;26 focused stage/scheduler/recovery/render tests passed; typecheck/lint/build/diff-check passed. Focused actual Node/Python regression checks passed4/4 (other cases deliberately filtered), covering real model execution and crop binding. The prior full native19/19 and native import29/29 evidence remains recorded above.

## Pending milestone acceptance

Combined import/analysis lifecycle integration, private browser review, complete built-service/SIGKILL acceptance and extension regression checks remain pending. No Chrome review checks or representative studio benchmark have been performed. No studio photographs have been used.
