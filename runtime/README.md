# Analysis packaging inventory

The committed locks are the release inputs. The private `runtime.json` is the installed inventory: it records every runtime/model/notice file hash, byte count, symlink target, native dependency and version. Its SHA-256 contributes to the analysis fingerprint, along with the immutable worker package and policy. Keep that private manifest with deployment/measurement records; do not copy one host's paths or fingerprint onto another host.

## Locked release inputs

| File | SHA-256 |
| --- | --- |
| [python-pins.json](../runtime/python-pins.json) | `943b086701e37990330bacb0045b0ed76a0eb7f690287639f16387abf7cf2633` |
| [requirements.lock](../runtime/requirements.lock) | `53a73b1b69c146288dc6210ded74a9d04fc865d56c777a5870375753c797e557` |
| [models.lock.json](../runtime/models.lock.json) | `0094e12e6fd8ea683ba0677e304d3ae7b7b6141a3599e9550fdc56fe73b03bb7` |
| [build-deps.lock.json](../runtime/build-deps.lock.json) | `ffc11379025db598202976ee342c842f97500d43fc37bebb11beddd51928a64e` |
| [vision-native.lock.json](../runtime/vision-native.lock.json) | `9424a54cdeecaf05171b9b7070aa92a9a8c5b053cc83f8922a041f9fe023a7b0` |
| [pcre-native.lock.json](../runtime/pcre-native.lock.json) | `189cc57580e40a291fe9b75f0f3a359ae6c2ca9509c99d6d375c7ff3521ba87b` |
| [fixtures.lock.json](../runtime/fixtures.lock.json) | `61eb2c74a0776189cecec587c8f370c6a2ff23d854847d3d6c5deab8255b5f7e` |
| [NOTICE.md](../runtime/NOTICE.md) | `b72b3220ed0a5924a509a731b1156a7be6f6065ae7c4dddeff228af236d2b65e` |
| [resources/evaluation/NOTICE.md](../resources/evaluation/NOTICE.md) | `620efd0fc5eb823bc183bba5e7fa632f19bccd9438da536018f0108038953ab5` |
| [resources/unicode-17.0.0/LICENSE.txt](../resources/unicode-17.0.0/LICENSE.txt) | `e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96` |

`python-pins.json` pins CPython3.12.16 source (20,839,652 bytes, SHA-256 `b5796915dc45ff745cfb4e990a7e7c93d6f546328a102ce31448d69ebc37575c`) and primary wheel hashes. `requirements.lock` contains the complete nineteen-distribution wheel versions and download hashes; installation uses `--require-hashes`. Pip25.0.1 is also verified in the installed inventory. The pinned platform is Linux x86-64/CPython3.12; do not resolve a new transitive lock during normal deployment.

The locked OpenCV wheel contains optional Qt desktop libraries/platform plugins, FFmpeg video libraries and AVIF codec libraries. This server accepts JPEG, PNG and WebP still images and uses OpenCV for headless inference; it does not open desktop windows, decode video or accept AVIF, so those optional dependency closures are excluded from the runtime dependency audit. Their files remain hash-verified in the inventory.

| Role | Asset bytes | SHA-256 | Terms |
| --- | --- | --- | --- |
| yunet | 232,589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` | MIT |
| person | 4,602,795 | `0720bf247bd76e6594ea28fa9c6f7c5242be774818997dbbeffc4da460c723bb` | Apache-2.0 |
| segment | 16,371,837 | `c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0` | Apache-2.0 |
| blazeface (evaluation only) | 1,083,786 | `3698b18f063835bc609069ef052228fbe86d9c9a6dc8dcb7c7c2d69aed2b181b` | Apache-2.0 |

YuNet supplies box/score proposals; keypoints are discarded. EfficientDet-Lite0 retains only person detections, with the native25-total result cap checked before filtering. SelfieMulticlass categories1–5 plus face/person boxes form the automatic exclusion mask, with one canonical dilation before manual restores. BlazeFace is only the offline evaluation comparator. No embedding, recognition or identity output is loaded or retained.

The installed prefix retains and hashes CPython, wheel and bundled-native licenses, YuNet's license, MediaPipe model cards, EfficientDet publisher evidence and private native package copyright files. Read [NOTICE.md](NOTICE.md) before redistribution. Framework and model terms are separate. `resources/evaluation/NOTICE.md` documents the NASA public-domain technical fixture; it is not a representative studio dataset.

## Setup and upgrades

For the full Docker-contained service on Linux amd64 or Docker Desktop for Apple Silicon, use the [studio Docker setup](../README.md#docker-development-deployment). The image builds this runtime from the committed locks and hash-verifies source, wheels, models and native archives. Docker Desktop acceptance is tracked separately; amd64 emulation is not assumed to work until that run passes.

From the package directory, on a supported Linux cgroup-v2 host with a working user systemd manager and bubblewrap:

```sh
npm ci
npm run build
npm run runtime:analysis:provision -- --directory /absolute/private/runtime --log
npm run runtime:analysis:stage -- --directory /absolute/private/runtime
npm run runtime:analysis:verify -- --directory /absolute/private/runtime
```

Use C development headers for zlib/OpenSSL/libffi/bzip2/xz. The optional `--private-build-deps` provisioning flag instead extracts the thirteen pinned Ubuntu26.04 archives without changing system packages; fresh private provisioning also incorporates the two GLES/EGL CPU-loader packages. This fallback is host-specific. Missing dependencies, unsupported controls and changed files remain unavailable; no alternate host Python or unconfined execution is used. Setup downloads are explicit; startup does not download anything. Set `STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY` to the exact provisioned absolute prefix and preserve it when mounting workers.

For an already verified private runtime that lacks the recorded GLES/EGL extension, run `npm run runtime:analysis:native -- --directory /absolute/private/runtime` before source staging. Existing files remain immutable; the extension and source staging change the fingerprint. Finish/cancel old jobs first or preserve their original runtime for resumption. The shared importer fingerprint also changes when its launcher/package lock changes; do not rewrite old job fingerprints.

A specific host update changed the formerly recorded PCRE10.46 library. `node scripts/stage-pcre-native.mjs --directory /absolute/private/runtime` supports only that known old generation: it verifies all other files/links/host libraries, then privately stages the patched `10.46-1ubuntu0.1` archive from `pcre-native.lock.json` and atomically updates the inventory. It never blesses arbitrary host drift or modifies system packages. Fresh installs record their actual dependency closure; they do not need this migration. Other drift requires an explicit reviewed reprovisioning/update and new fingerprint.

`dist/workers/analysis-runtime.json` and `workers/<sourceSha256>/` pin Node and Python sources together. Retain the Node executable and installed `node_modules` with the built worker bundles. Moving/changing a prefix, wheel, model, native library, symlink or worker invalidates verification rather than silently changing results.

## Evidence and rollout

Actual CPU containment, models, crop/mask rendering, kernel peak memory and cleanup were exercised in the [evaluation addendum](../../docs/proposals/2026-11-06-studio-detection-evaluation-addendum.md) and [acceptance record](../../docs/manual-testing/2026-11-01-studio-detection-review.md). Reported fixture times are observations, not batch throughput commitments. Representative authorized annotations across pose, lighting, costume, makeup, occlusion, skin tones and multiple-person scenes are still needed before setting studio-quality thresholds or enabling general intake. Background descriptors/similarity and optional identity grouping have no implementation in this package.
