# Private studio image intake and mosaic production

**Studio discussion proposal — 30 October 2026**

This proposal describes a service for receiving images contributed by performers or studios, organizing them into declared profile collections, preparing face crops, and producing artwork. The operator would run a separate private deployment for each studio.

The software and hardware recommendations below are proposed capabilities. They have not been implemented or benchmarked in Chat Bridge. This is a proposal and phased delivery plan, rather than an approved engineering specification.

The project owner accepted this as the proposal baseline. The [delivery roadmap](../superpowers/plans/2026-10-30-studio-media-roadmap.md) and [first implementation plan](../superpowers/plans/2026-10-30-studio-media-foundation.md) turn its initial workspace/registration slice into reviewable engineering tasks; later capabilities remain separate milestones.

Related discussion: [background similarity with people excluded](2026-10-30-studio-background-similarity-proposal.md), covering separate comparisons of room/set correspondence and scene style.

Separate optional capability: [grouping within contributed studio collections](2026-10-30-studio-collection-grouping-boundary.md). Its clarified scope is all eligible submitted collections within one studio, across photographers and sets, with participant opt-in and reviewed metadata. It has no access to Chat Bridge captures or external face-search services.

## Decisions supplied by the project owner

- Operate a separate private deployment for each studio.
- Accept ZIP uploads of at most **1 GB at a time**. This proposal interprets GB as **1,000,000,000 bytes**; the interface must display that definition.
- Support collections contributed by individual performers and studios, including collections assembled through multiple uploads.
- Organize images by profile and support face mosaics for art projects.
- Preserve extension points for image processing and sorting.
- Allow optional, explicitly designated scene baseline images to be mixed with regular images in the same ZIP.
- Reserve a separate optional person-grouping branch for directly contributed studio collections, spanning photographers, projects, sets, and uploads within that studio. Its metadata supports tentative associations, reviewed groups, qualified counts, and browsing; it is separate from Chat Bridge image collection.

The base import/art workflow uses contributor declarations and human review for profile assignment, and artistic properties such as color, brightness, and composition for sorting. The optional contributed-collection grouping branch is described separately and requires participant opt-in specifically covering studio-wide grouping. Cross-site face search and account discovery remain outside the combined proposal. Detection scores must never be displayed as identity confidence.

## Recommended approach and alternatives

**Recommendation:** use a private server with CPU processing, resumable uploads, a durable job queue, a replaceable face detector, and Sharp/libvips for image preparation and rendering. Benchmark YuNet and MediaPipe on representative contributed images before selecting the production detector. Start with YuNet as the batch-processing candidate, rather than purchasing a GPU in advance.

| Approach | Benefit | Cost or limitation | Recommendation |
| --- | --- | --- | --- |
| Private server processing | Jobs continue after the browser closes; consistent resource limits, review records, and backups | Requires server operations, storage, and maintenance | Baseline for each studio |
| Browser processing | Useful for previewing crops before submission; inference can stay on the contributor's device | Device performance varies; large jobs need interruption recovery and may not finish after the page closes | Optional preview feature |
| Managed detection API | Outsources model operation | Introduces another image processor, network dependency, and usage charges | Consider only through a separate studio decision |

MediaPipe provides JavaScript detection, but detection calls block their executing thread; a browser implementation should use a worker. [MediaPipe web guide](https://developers.google.com/edge/mediapipe/solutions/vision/face_detector/web_js)

## What the studio would receive

1. A private upload and collection interface with progress, interruption recovery, and a clear per-file import report.
2. Profile collections based on folders, a manifest, or reviewer assignments, with the origin of each assignment visible.
3. Face detection and crop previews, with manual correction and an exception queue for difficult images.
4. Artistic filters for color, lighting, sharpness, image orientation, and framing.
5. Contact sheets, grid mosaics, and photomosaics assembled from approved source images.
6. Export records identifying the source assets and permissions used in each artwork.
7. Access, retention, deletion, backup, and operator-access settings agreed for that studio.

A detector locates a face; it does not establish who appears in a picture. The optional collection-grouping branch proposes associations for review separately from detection. There is no automatic account discovery or platform-profile merging in this workflow.

## Upload and profile assignment

### Supported submission methods

| Method | Intended use | Assignment behavior |
| --- | --- | --- |
| One declared profile per upload | A performer contributes their own collection | Associate files with the selected collection; review images containing additional people |
| One folder per profile | A studio has already organized its collection | Preview folder-to-profile assignments before importing them |
| Manifest accompanying the ZIP | A studio uses stable internal profile references | Assign files from explicit manifest entries and preserve assignment provenance |
| Mixed or unlabeled collection | The contributor needs help organizing files | Import into an unassigned collection for manual selection and review |

An optional CSV manifest would contain `path`, `profile_ref`, `permission_ref`, and optionally `sha256`. Proposed scene-reference fields are `asset_role` (`source` or `scene_baseline`) and an optional studio-local `scene_ref`. Unassigned media and scene baselines may leave `profile_ref` blank. Use studio-local references rather than requiring legal names. Permission records can remain with the studio, with the service retaining the reference, approved uses, and expiry information it needs.

Example:

```csv
path,profile_ref,permission_ref,asset_role,scene_ref
collection-a/photo-001.jpg,profile-a,release-2026-001,source,
collection-b/photo-002.jpg,profile-b,release-2026-002,source,
references/room-a.jpg,,reference-permission-001,scene_baseline,room-a
```

The manifest is one proposed way to mark a baseline; explicit selection in the import review interface should also work. Baselines need no separate ZIP or special folder. An image without a designation remains ordinary media even if no person is detected. Baseline designation does not expand artwork permissions.

Folder names and manifests are contributor claims, not identity verification. Conflicts between an explicit manifest and a folder assignment require review. Repeated uploads of identical bytes may reuse storage within that studio, but must not merge profiles or discard separate permission and submission records.

For a picture containing several people, assigning the image to a profile does not assign every detected face to that person. A reviewer must select the intended region and confirm the approved use; other regions remain excluded from the artwork library. Even a single-face image remains subject to the contributor's declaration and review policy.

### Initial import limits proposed for the pilot

Only the 1 GB upload limit is an owner-supplied requirement. The other numbers below are recommended starting limits to validate with a studio.

| Limit | Proposed setting |
| --- | --- |
| Compressed ZIP size | 1,000,000,000 bytes maximum |
| Concurrent uploads | One active upload per studio deployment |
| Expanded archive contents | 8 GiB maximum, enforced while reading actual entry bytes |
| Archive entries | 10,000 maximum, including non-image entries |
| Individual image size | 64 MiB maximum |
| Decoded image dimensions | 64 million pixels maximum |
| Initial image formats | Static JPEG, PNG, and WebP |
| Nested, encrypted, or multipart archives | Reject with an explanation |
| Other codecs, RAW files, and animation | Report as unsupported; do not silently discard or convert |

Use resumable uploads with small requests, for example 4 MiB chunks, rather than a single 1 GB request. Upload authorization, size enforcement, expiration, and final integrity verification still belong to the application. The tus protocol supports resumption, and tusd is its reference server implementation. [tus protocol](https://tus.io/protocols/resumable-upload), [tusd](https://github.com/tus/tusd)

Validate paths, file signatures, duplicate normalized paths, and manifest references. Reject absolute paths, parent-directory traversal, symbolic links, and special files. Decode in a constrained process with limits on time, memory, pixels, and expanded bytes. Keep staging outside public web paths. These are archive-ingestion controls; compressed file size alone does not bound extraction cost. [OWASP upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)

A completion report must account for every archive entry: imported, rejected, ignored with a stated reason, or awaiting review. A partially rejected archive must never be reported simply as a successful complete import.

## Processing and extension points

The proposed stages are: receive and verify the archive; validate its entries; preserve original bytes; apply declared assignments; normalize orientation; detect faces; review and approve crops; calculate artistic properties; select tiles; render an artwork; record its source dependencies.

Preserve these narrow extension points:

| Extension point | Inputs and outputs | Boundary |
| --- | --- | --- |
| Submission mapping | Folder or manifest declarations and reviewer actions become profile assignments with provenance | No inference of identity from appearance |
| Face detector | An upright image becomes face rectangles, detection scores, and optional basic crop landmarks | No identity output or facial embeddings |
| Person detector and segmentation | An upright image becomes person regions, exclusion masks, and uncertainty flags | Locate people for exclusion; do not identify or compare them |
| Optional studio collection grouping | Eligible contributed appearances become proposed studio-local group associations | Separate participant opt-in; no Chat Bridge captures, external lookup, or cross-studio comparison |
| Crop preparation | A selected rectangle and framing rules become a versioned derivative image | Originals remain unchanged |
| Artistic analysis | A crop becomes palette, luminance, contrast, sharpness, and framing measurements | No demographic, emotional, or identity labels |
| Artistic sorting and tile selection | Approved candidates and artwork settings become an ordered set of tile choices | Compare color and composition; do not compare facial identity |
| Mosaic rendering | Tile references, placements, and output settings become artwork files and a source manifest | No generative replacement of the depicted person |
| Permission and retention policy | Permission records and lifecycle events allow or block processing, downloads, and exports | A withdrawn source blocks new dependent outputs |

These are capabilities to design into the interfaces, not arbitrary executable plugins supplied in an archive. Store detector version, model checksum, settings, image orientation transform, crop coordinates, and processing status so results can be explained and regenerated.

A crop identifier is an image-region reference, not a person identifier. Keep profile assignment, detection results, and artwork approval as separate records. Replacing a detector must not silently overwrite a reviewer's crop or assignment.

Jobs need durable progress, bounded retries, cancellation, and recovery after a worker restarts. A failed image should not restart an entire collection. Analysis results may be reused for the same image and model configuration within one studio; assignment and permission decisions must remain independent of that cache.

### Placement of detection modules

Keep face/person detection and segmentation replaceable at the visual-analysis stage, **after validated decoding and orientation normalization, and before crop preparation or background-region selection**.

| Stage | Supported output | Downstream consumer |
| --- | --- | --- |
| Face detection | Face rectangles, detection confidence, and required crop landmarks | Crop preview and reviewer correction |
| Person detection and segmentation | Person regions, exclusion masks, and uncertainty flags | Background selection and exclusion review |
| Background analysis | Features from approved background-only regions | The separate scene-correspondence and style comparisons |

Imports and original-image storage must not depend on a particular detector. A replacement model produces a new version of its analysis results and must preserve reviewer edits. It does not gain authority to change declared profile assignments or artwork permissions.

Detection, segmentation, cropping, and background analysis remain distinct modules. The separately scoped [collection-grouping branch](2026-10-30-studio-collection-grouping-boundary.md#placement-in-the-architecture) runs after normalized media and required region detection and publishes proposals through the review/metadata service. It does not place identity decisions inside these detectors or feed them into the background comparison. Document each capability by name rather than using the ambiguous term "biometric detection."

## Current software and model candidates

Sources were checked on 30 October 2026. Resource figures in the final column are **proposed process budgets for a pilot**, including decoding overhead; they are not published model minima or measured peak memory. Test and adjust them on the selected hardware.

| Component | Functionality and strengths | Limitations and licensing | Initial resource allocation |
| --- | --- | --- | --- |
| **OpenCV YuNet** | Lightweight ONNX face detector; CPU execution is demonstrated by the upstream project. Strong candidate for a server batch worker. | Benchmark difficult poses and small faces. The YuNet directory uses MIT terms. Pin a compatible runtime/export pair: upstream distinguishes a 2026 dynamic-shape export from the earlier export. [Model notes](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/README.md), [CPU demo](https://raw.githubusercontent.com/opencv/opencv_zoo/main/models/face_detection_yunet/demo.py), [license](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/LICENSE) | Start with one CPU worker, 1–2 CPU threads, and a 2 GiB memory limit; no GPU allocation |
| **MediaPipe Face Detector / BlazeFace** | Face locations and six basic keypoints; web and Python integrations. Short-range and full-range variants target different image compositions. | Evaluate close portraits and wider group shots separately. The framework is Apache-2.0; record the selected model asset's own terms and checksum before distribution. [Models](https://developers.google.com/edge/mediapipe/solutions/vision/face_detector), [Python guide](https://developers.google.com/edge/mediapipe/solutions/vision/face_detector/python), [framework license](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE) | Trial the CPU path with the same 2 GiB worker budget; browser preview runs in a worker; no dedicated GPU purchase |
| **MediaPipe Face Landmarker, optional** | Dense geometry: 478 three-dimensional landmarks. Could support more controlled crop framing or alignment. | More functionality than the initial crop workflow needs. Omit expression outputs from the stored schema; retain only required geometry. Check the exact model asset's terms. [Capabilities](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker) | Separate experiment with a 2–4 GiB process budget; enable only if crop-review results justify the extra processing |
| **Sharp with libvips** | Deterministic resizing, crops, color operations, and output preparation; no AI model or training required. | Bound concurrency and decoded dimensions. Sharp is Apache-2.0; libvips is LGPL-2.1-or-later. Preserve dependency notices and evaluate the packaged codecs. [Sharp](https://sharp.pixelplumbing.com/), [Sharp license](https://raw.githubusercontent.com/lovell/sharp/main/LICENSE), [libvips](https://github.com/libvips/libvips) | Allocate 2–4 GiB to routine derivative work; large render jobs get a separate budget; no GPU allocation |
| **tusd** | Resumable upload service, separated from image processing. | Authentication and studio scoping must be integrated; uploads are not trusted just because tusd received them. Upstream uses MIT terms. [Project](https://github.com/tus/tusd), [license](https://raw.githubusercontent.com/tus/tusd/main/LICENSE.txt) | Start with a 512 MiB process budget and disk-backed staging; verify memory and connection behavior during interrupted uploads |

These allocations are containment settings to test, not evidence that every permitted input will finish within them. An exhausted budget must produce a visible per-file failure or a controlled retry, rather than terminating the main application.

The base artwork workflow needs no training or fine-tuning, facial recognition model, or vector-search database. The optional collection-grouping branch has no selected model or implementation in this proposal, and its resource needs require separate evaluation. Source-code licensing, model-weight terms, and contributors' image permissions are separate records; one does not establish the others.

## Mosaic functionality

Support two outputs first:

- **Grid mosaic/contact sheet:** arrange approved face crops using a chosen order, spacing, and background.
- **Photomosaic:** approximate a contributed target artwork using crop palettes and brightness, with tile-reuse limits and layout controls.

Keep tile selection deterministic and record its settings. The studio can select allowed profiles, approved projects, minimum crop size, output dimensions, and maximum reuse of an individual image. A target artwork needs its own permission record where applicable.

Use thumbnails for tile selection and access higher-resolution crops only during rendering. Do not decode the complete collection simultaneously. Libvips provides grid assembly, and Sharp can write deep-zoom image pyramids for large previews. [libvips grid assembly](https://www.libvips.org/API/current/type_func.Image.arrayjoin.html), [Sharp tile output](https://sharp.pixelplumbing.com/api-output/#tile)

For print production, validate color profiles, dimensions, and the printer's required format. Use a separate bounded render job and evaluate tiled TIFF/BigTIFF for large outputs; format support does not by itself guarantee a low-memory pipeline. [libvips TIFF output](https://www.libvips.org/API/current/method.Image.tiffsave.html)

Each artwork must retain its tile-to-source dependencies. If permission for a source is withdrawn, stop serving affected hosted outputs and offer regeneration without that source. Copies already downloaded or physically printed cannot be recalled by deleting the server's files.

## Resource and capacity proposal

### Per-studio deployment sizes

These are sizing hypotheses for the complete service, not vendor minimum requirements or performance promises. Cumulative library size and render dimensions matter more than a detector's model-file size.

| Tier | Compute and RAM | Data storage starting point | Intended operation |
| --- | --- | --- | --- |
| Pilot | 4 vCPU, 8 GiB RAM, no dedicated GPU | 100 GiB usable SSD plus independent backup storage | One detection worker; serialize substantial rendering with detection; evaluate a collection of roughly 10,000 typical photos |
| Regular studio | 8 vCPU, 16 GiB RAM, no dedicated GPU | 500 GiB usable SSD, increased with retention and library growth | Start with two detection workers and one bounded render job; measure contention before increasing concurrency |
| Larger print workloads | 16 vCPU, 32–64 GiB RAM, no dedicated GPU initially | Workload-sized source storage plus approximately 100 GiB render scratch to validate | Isolate a large render from interactive review and intake; determine any accelerator need from measurements |

Do not allocate every process the host's full thread count. Configure detector and libvips concurrency together. Sharp exposes cache and concurrency controls, but native decoder memory still needs process-level measurement and containment. [Sharp resource controls](https://sharp.pixelplumbing.com/api-utility/)

### Storage example

Assume, for illustration, a retained library of 100,000 images averaging 3 MiB, and 100 KiB of derivatives per image. Actual values must come from the pilot, especially for images with several approved crops.

| Item | Approximate space |
| --- | --- |
| Original images | 293 GiB |
| Derivatives | 9.5 GiB |
| One uploaded 1 GB ZIP | 0.93 GiB |
| Expanded-entry/working allowance | 8 GiB |
| Example retained exports | 20 GiB |
| Total before reserve | 331 GiB |
| Capacity needed at 80% maximum planned occupancy | 414 GiB |

A 500 GiB usable data volume is a reasonable starting estimate for that example, **excluding independent backups and their history**. A roughly 10,000-image pilot fits the same assumptions on 100 GiB. Hash deduplication may reduce usage, but capacity planning should not depend on it.

The general calculation is `(originals + derivatives + upload staging + working space + retained exports) / 0.8`. Include all queued uploads in staging calculations; limiting one active upload does not limit completed uploads waiting for processing. Enforce byte quotas on queued archives and reserve extraction space before accepting further work.

### Upload time and processing time

Uploading 1 GB takes about **80 seconds at 100 Mbps** or **6 minutes 40 seconds at 20 Mbps**, before protocol overhead and retries. These are arithmetic network lower bounds, not delivery promises. Resumption avoids restarting an interrupted upload from zero.

Processing time must be measured end to end, including reading, decoding, orientation, detection, crop writing, and database commits. For 100,000 images, an observed sustained rate of 2 images/second implies about 13.9 hours; 10/second implies 2.8 hours; 25/second implies 1.1 hours. These are illustrative rates, not predictions for the proposed hardware.

Hosting cost should be quoted after selecting the deployment region and retention terms: compute hours, source and derivative storage, backup history, export storage, bandwidth, and operator support. No provider pricing or monthly cost is assumed here.

## Studio control and participant permissions

Propose the following terms and operational behavior for studio review:

- Each studio gets its own deployment, database, original-image store, credentials, encryption keys, queues, and backups. Separate deployments do not imply separate physical servers unless that is contracted.
- Require HTTPS for upload, review, and download. Encrypt persistent image storage and backups, and document which operator or infrastructure account can use each studio's keys.
- Keep source images and processing inside the studio's deployment. Bundle reviewed model assets during deployment; image-processing workers have no outbound network access by default.
- Do not pool images, hashes, profiles, or artwork libraries across studios. Do not use contributions for training, fine-tuning, or a shared image product.
- Record approved purposes for each profile or submission: storage, crop preparation, internal preview, artwork production, and any public distribution. A studio upload must include the required participant authorizations; employment alone is not treated as that authorization.
- Treat optional studio-wide person grouping as a separate participant opt-in purpose. Photographer upload authority and artwork permissions alone do not enable it; consent and eligibility must cover the contributed collections being compared.
- Use scoped contributor, reviewer, artist, and administrator access. Artist access can be limited to approved crops and project assets. Require authenticated downloads that recheck permissions; source storage is not public.
- Record operator access, changes to assignments, approvals, exports, and deletion requests. Establish time-limited operator access instead of an undocumented permanent ability to browse every collection.
- Preserve originals privately; normalize orientation and strip unnecessary personal metadata from derivatives and exports. Keep color handling explicit so stripping metadata does not accidentally change print appearance.
- Agree retention periods before ingestion. Suggested starting points are deletion of a verified import's ZIP after 48 hours, abandoned uploads after seven days, and backups expiring within 30 days. Original and artwork retention follow the agreed project term. These are proposed settings, not existing service guarantees.
- A withdrawal must cancel pending jobs, revoke the affected access grants, remove originals and derivatives when no other authorized references require them, stop serving dependent hosted artwork, and invalidate dependent exports. Restore procedures must reapply deletion records before making restored data accessible. Explain backup expiry and already-exported copies explicitly.

Permit a participant or studio to correct declared assignments without changing the underlying image or pretending that the detector verified the correction.

## Relationship to the existing Chat Bridge catalog

The current catalog is a Node/React service with SQLite and a local image volume. It retains capture histories and deduplicates identical bytes. Its image store and integrity inspection enforce an 8 MiB individual-image limit; its HTTPS proxy currently limits a request to 10 MB. The initial storage budget is 10 GiB. [Catalog overview](https://github.com/jasoncot/google-chrome-plugin-chat-bridge/blob/ec3267ba630340906094ba0147b15bf8538a4c4e/catalog-server/README.md), [content store](https://github.com/jasoncot/google-chrome-plugin-chat-bridge/blob/ec3267ba630340906094ba0147b15bf8538a4c4e/catalog-server/src/images/contentStore.ts), [integrity inspection](https://github.com/jasoncot/google-chrome-plugin-chat-bridge/blob/ec3267ba630340906094ba0147b15bf8538a4c4e/catalog-server/src/images/reconcile.ts), [proxy configuration](https://github.com/jasoncot/google-chrome-plugin-chat-bridge/blob/ec3267ba630340906094ba0147b15bf8538a4c4e/catalog-server/Caddyfile)

The studio workflow therefore needs a separate media domain and original-image store, rather than treating a ZIP or a large contributed photograph as an ordinary capture upload. Resumable requests can remain small; increasing the existing proxy request limit to 1 GB would not create resumability or change image-integrity limits.

Recommended integration boundaries:

- Keep studio profiles separate from platform-native subject identifiers. A contributed collection must not invent a platform identity or alter observed profile history.
- Let the media API own its database and storage lifecycle. Workers return results through that API; do not give several processes uncontrolled write access to the catalog's SQLite database.
- Keep imported originals, staging, crops, and mosaics outside the catalog's existing orphan cleanup. The media service needs its own reference accounting and deletion handling, including artwork dependencies.
- Add optional catalog navigation only through explicitly declared profile associations. Do not infer links from pictures, matching usernames, or an identical image file.
- Preserve the catalog's existing backup and integrity guarantees. The new media database, originals, derivative references, permission records, and deletion records need their own tested consistent backup/restore procedure.

The existing catalog does not currently provide studio import, contributor/reviewer roles, permission withdrawal, or mosaic rendering. Those are delivery work, not features a proposal can promise are already available.

## Phased delivery and acceptance

| Phase | Deliverable | Evidence required before progressing |
| --- | --- | --- |
| 1. Representative pilot | Compare YuNet and MediaPipe on 500–2,000 authorized sample images; test crop preparation and a small mosaic | Measured detection precision/recall on annotated face regions, crop acceptance rate, end-to-end throughput, peak RAM, disk usage, and a model/runtime/license inventory |
| 2. Reliable intake | Resumable 1 GB ZIP uploads, inventory, declared profile assignments, limits, and durable jobs | Interrupt and resume a maximum-size upload; restart during import; verify no lost files or duplicated submission records; test traversal, expansion limits, corrupted images, and exhausted storage |
| 3. Review and control | Crop correction, assignment provenance, purpose approvals, access roles, withdrawal, and deletion | Demonstrate a multiple-person review, a corrected assignment, denied cross-studio access, a withdrawal during processing, and a restore that preserves deletion decisions |
| 4. Artwork workflow | Contact sheets, artistic sorting, photomosaic selection, preview, export, and source manifests | Every tile has an approved source; limits on reuse work; withdrawn sources block outputs; a representative print export has correct dimensions and color handling |
| 5. Studio operation | Deployment automation, quotas, monitoring, backups, support procedures, and any explicit catalog links | Restore a complete studio workspace; show queue and capacity reporting; prove isolation and publish measured operating limits and retention settings |

Keep early stages in an isolated workspace with synthetic fixtures or images explicitly authorized for that pilot. General studio intake starts only after access isolation, participant-purpose controls, withdrawal handling, and backup/restore have been demonstrated; the phase numbering does not authorize live intake before those controls exist.

Choose the production detector using pilot results rather than mobile inference benchmarks alone. Set studio-specific throughput and crop-quality targets after the baseline is measured. Introduce a GPU only if the resulting measurements identify a model-compute bottleneck and the benefit exceeds the extra hosting and maintenance cost.

## Choices still needed before an implementation specification

- Expected cumulative image count, typical dimensions, and average file size; the upload ceiling alone does not answer these.
- Whether studios can supply profile folders/manifests, who reviews exceptions, and who may approve artwork for export.
- Retention periods, backup location, deployment region, operator access, and approved distribution purposes.
- Desired print dimensions, output formats, color requirements, and whether a target artwork is supplied.
- Whether a studio wants any explicit links to existing platform profiles, or a standalone art library.

The separate-deployment model and 1 GB upload limit are established requirements. Other settings in this proposal remain recommendations for discussion. No production data, application code, infrastructure, or external studio communications have been changed by preparing it.
