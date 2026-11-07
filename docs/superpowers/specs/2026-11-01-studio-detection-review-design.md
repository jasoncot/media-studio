# Studio detection, crop correction and exclusion review

**Owner-approved milestone 4 design — 1 November 2026.** Builds on the merged [import service](../../../studio-media-server/README.md), [delivery roadmap](../plans/2026-10-30-studio-media-roadmap.md), [studio proposal](../../proposals/2026-10-30-studio-image-processing-proposal.md) and [background addendum](../../proposals/2026-10-30-studio-background-similarity-proposal.md). The owner selected YuNet plus MediaPipe and a private page for inspecting and correcting results. The [detailed implementation plan](../plans/2026-11-01-studio-detection-review.md) was approved for direct implementation. Technical implementation, contained image processing, private browser review and fixture evaluation are implemented. [Acceptance evidence](../../manual-testing/2026-11-01-studio-detection-review.md) records actual checks; representative studio-quality assessment and operating rollout remain pending.

## Intent and scope

Let an operator turn an eligible imported photograph into proposed face crops and person exclusions, inspect those proposals visually, correct mistakes and retain an explicit reviewed revision. These are the source regions for later artwork and background-comparison milestones.

Keep one deployment/database/private volume per studio. Retain original bytes and photographer/submission provenance. Image-level declared profiles remain separate from detected regions; a region ID is not a person ID. The optional [collection-grouping boundary](../../proposals/2026-10-30-studio-collection-grouping-boundary.md) stays reserved, without a matching model, embeddings, identity comparisons or implementation tasks.

This milestone includes normalized previews, face/person detection, person segmentation, editable crops/exclusions, a small operator review UI, versioned analysis/review records, durable jobs and derived-file withdrawal. It includes a reproducible evaluation harness and a documented quality assessment when representative authorized samples are available.

Scene descriptors, correspondence/style scores, mosaic layout/render/export, original downloads, public hosting and general participant/contributor roles remain later milestones. Detection must not infer identity, demographics, expression, permission or baseline status. A successful import, detection or crop review does not approve artwork use.

## Decisions and approaches

Owner decisions carried forward: separate private studio deployments; ZIP uploads <=1,000,000,000 bytes; mixed explicitly designated baselines; distinct later correspondence/style comparisons; optional grouping across contributed collections within one studio; private visual correction of detections; **YuNet plus MediaPipe** for the next design.

| Approach considered | Benefit | Cost | Decision |
| --- | --- | --- | --- |
| YuNet face detection plus MediaPipe person detection/segmentation in server workers | Independent face-detector replacement; retains the established batch-processing candidate; one local operator workflow | Two native runtime dependency families to package and evaluate | Owner-selected recommendation |
| MediaPipe for face/person detection and segmentation | Fewer runtime families and common task APIs | Its face candidates must still be evaluated on studio compositions, with less independent face-detector separation | Comparison alternative, not the default pipeline |

Use the existing Node/TypeScript API and SQLite owner. Add React/Vite review assets under `studio-media-server/ui`, served by that same loopback service. Proposed native runtime: a dedicated Python 3.12 environment for OpenCV and MediaPipe, launched by the existing containment adapter; Sharp remains in contained Node derivative workers. Python, limits, UI details and record contracts below are engineering calls proposed here, rather than additional owner-supplied requirements.

## Current integration constraints

- `originals/originalStore.ts` currently exposes candidate access, publication and withdrawal, but no retained-original read contract. Add an entry-scoped read/pin contract; do not manufacture a candidate or expose a blob filesystem path.
- Existing `media_read_pins` refer to candidates. Introduce durable retained-original/derived read and job pins, coordinated with the same per-blob serialization used for publication and deletion. The parent owns file access, durable accounting and reference publication.
- Existing worker kinds and run ownership describe import attempts. Introduce analysis job/attempt ownership explicitly, including database constraints and recovery. A completed import is not a running analysis attempt. Preserve existing worker identities and stopped-state records during migration.
- `review/reviewService.ts` is an image-level declaration review. Keep its revisions and action results intact; add region/exclusion review separately.
- Existing HTTP routes require a Bearer header before lookup/body handling. Extend that boundary for authenticated preview streams and browser requests; do not introduce query-string tokens or unauthenticated image URLs.
- Existing intake, original-store budgets, source leases and ZIP retirement remain in force. Analysis reads retained originals and must work after the ZIP has retired.

## Operator workflow

1. Open the private review page and enter the studio operator credential. Show eligible imported entries filtered by submission, photographer, project, declared profile and review state, with provenance beside each image.
2. Record or select explicit authorization for this pilot's detection/crop-preview and exclusion-review purposes. Entries without that authorization remain unavailable for processing or image preview.
3. Start a versioned analysis for selected entries or a submission. The browser may close; server jobs continue. Show normalization, detection, segmentation, failure and review status separately.
4. Inspect an upright preview with independently toggled face rectangles, person rectangles and exclusion overlay. Display detection scores as model scores, never identity confidence. Zero detections means no proposal, not no people.
5. Move/resize a proposed crop, reject a false detection or draw a missing face region. Choose framing from the original upright image; show a crop preview immediately using the authenticated display preview. A crop may remain unassigned or receive one explicit studio-local profile label; image-level profile declarations are context, not automatic labels for every face.
6. Correct exclusions with rectangles, polygons and add/remove brush strokes. Review reflections, partial bodies, screens/posters, text/logos and uncertain boundaries. These controls modify image regions, not an identity record.
7. Save an explicit crop-review revision and a separate exclusion-review decision. Distinguish draft, accepted/excluded crop, exclusions needing review, reviewed exclusions and pending derivative rendering. Persist edits before attempting background render admission; a full queue cannot discard saved geometry.
8. Reprocessing creates a new machine proposal version. The accepted review remains visible and usable against its recorded basis; adopting a new proposal is an explicit review action. Never silently replace edits or attach an old mask to a new source/transform.

The first UI is deliberately an operator review workspace. It includes a collection list, image workspace, crop list and run/provenance panel; keyboard navigation, labelled controls, zoom/pan, undo within an unsaved draft and visible unsaved/stale-edit states. It does not include a new browser ZIP uploader or studio staff account management.

## Image geometry and derived media

Originals remain unchanged. A contained Sharp worker applies all eight EXIF orientation cases, converts to a documented sRGB/RGB8 working representation and strips EXIF/GPS from display/crop derivatives. Persist encoded dimensions, upright dimensions, orientation transform, scaling/letterbox transform, color conversion and preprocessing version. Reject malformed transformations.

Use upright original-image pixels as canonical review coordinates, with a top-left origin. Regions have finite, bounded coordinates; rectangles use half-open bounds and a documented rounding rule. The UI converts CSS/preview coordinates through the stored transform. Model input scaling and mask-grid scaling are explicit, including mirrored orientations and non-square images. No geometric data is interpreted against a different transform version.

Proposed first-release bounds: analysis RGB <=1,280 pixels on its longest edge and <=1,638,400 pixels; display preview <=1,600 on its longest edge; thumbnail <=320; materialized crop preview <=512 on its longest edge. Do not upscale the analysis input or crop pixels. Preserve the full-resolution crop rectangle for later authorized rendering rather than substituting the small preview for the original.

Initial framing is a rectangle with an editable margin; no face warping, generative replacement or dense landmark alignment. Basic YuNet landmarks may remain internal to an evaluation adapter if needed, but the product result contract initially needs rectangles and scores only.

The normalization worker streams bounded raw RGB and display-preview output to the coordinator. RGB files are private temporary inputs, never HTTP assets. The vision worker receives only that sanitized RGB input, its dimensions and trusted read-only model/runtime files. Its result contains bounded region records and a single-channel mask; it receives no original metadata, photographer/profile names, database, credentials or other collections.

## Models and reproducibility

Sources checked on 1 November 2026. These are concrete initial candidates, not claims of adequate quality on this collection.

| Role | Initial candidate | Required evaluation/constraint |
| --- | --- | --- |
| Face proposals | YuNet `face_detection_yunet_2023mar.onnx` with an OpenCV 4.x CPU runtime | Pin a mutually compatible pair; evaluate small/profile/occluded faces and makeup/costumes. Upstream distinguishes this export from the newer dynamic-shape OpenCV 5.x export. [Model/runtime notes](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/README.md) |
| Person rectangles | MediaPipe Object Detector with EfficientDet-Lite0 int8; retain only the `person` category | Validate the exact label map and output filtering; test full/partial people and group scenes. This is a separate signal from the face detector. [Task/model guide](https://developers.google.com/edge/mediapipe/solutions/vision/object_detector) |
| Person mask | MediaPipe SelfieMulticlass 256x256 | Combine non-background human categories into one exclusion proposal. Its portrait-oriented training is a limitation to measure, especially with groups and reflections. [Segmentation model guide](https://developers.google.com/edge/mediapipe/solutions/vision/image_segmenter) |
| Face comparison candidate | MediaPipe BlazeFace full-range through the evaluation harness | Compare on the same annotated inputs; do not automatically switch the operational detector. [Face task guide](https://developers.google.com/edge/mediapipe/solutions/vision/face_detector) |

The detailed implementation plan must record immutable upstream asset URLs/revisions, SHA-256, exact Python/OpenCV/MediaPipe/NumPy package and wheel hashes, CPU delegate settings, label map and model-specific terms before model processing is implemented. One `cv2` package may own that namespace in the environment; do not install competing OpenCV wheels to satisfy dependencies by accident. If the selected pair cannot be packaged under the controls, resolve that compatibility problem in the plan instead of silently upgrading the model or weakening isolation.

YuNet's model directory uses MIT terms; OpenCV/MediaPipe framework terms and individual model-weight terms are separate inventory entries. Preserve exact notices and native dependency inventory. A framework license alone does not settle model distribution. No model is downloaded at service startup or by an uploaded archive. Runtime manifests are immutable and checksum-verified; untrusted contributed weights/configuration are unsupported.

A result fingerprint includes model hashes, runtime/native versions, inference thresholds, output limits, preprocessing/orientation/color policy and mask/postprocessing rules. Changing any of these creates a new result version. Missing assets, incompatible versions or unavailable containment disable that capability with a specific status; they do not disable import/review metadata or cause an unconfined fallback.

## Exclusion policy and review meaning

Construct a conservative automatic proposal from the person segmentation mask plus expanded face/person rectangles. Begin with all person-mask foreground categories rather than just face skin. Store the original bounded proposal and its settings separately from manual corrections.

The default expansion margin is an engineering parameter to measure and pin; the plan must choose its initial numerical value and scaling rule. The editor can reject false-positive region proposals, adjust their bounds, add exclusions and explicitly restore over-excluded areas. Every reduction of the automatic exclusion is visible in review history and requires a new review decision. Persist ordered edit geometry/strokes and a canonical effective-mask checksum; server validation/rasterization, not client-supplied pixels alone, determines the accepted mask.

If detection/segmentation fails or reaches its result limit, mark the output incomplete/needs review. Never substitute an empty mask and mark it successful. A reviewer may still draw exclusions manually against the normalized preview. Marking an image reviewed requires explicitly inspecting the full image; detected-region counts never certify that everyone was found.

Use labels such as **reviewed exclusions**, not a guarantee of people-free content. A baseline receives the same analysis and review as any other image. Neither a baseline declaration nor zero detections makes it automatically eligible for background comparison or artwork.

This milestone publishes an exclusion-review artifact, not scene descriptors or a generated replacement background. Milestone 5 must consume only current authorized background regions whose source, transform and reviewed-mask revision agree. Black/blurred cutouts and silhouette shapes must not become matching evidence; abstention/coverage thresholds belong to that later design.

## Authorization and browser access

Retain the operator-only, numeric-loopback deployment. Add a small append-only **pilot authorization** record scoped to contribution/entries and the two explicit purposes: detection/crop-preview review and person-exclusion review. Record the operator action, an evidence/reference label, scope, time, optional expiry and revocation. This is a studio/operator assertion for controlled pilot material, not automatic verification of a release or a substitute for the later participant/role workflow.

Existing `permission_ref` declarations do not enable these purposes. Missing, expired or revoked authorization blocks corresponding jobs, new previews and review publication. Check eligibility at job admission, before opening media and before publication. Any already allowed use under another independent contribution remains separate. Technical fixtures use explicitly marked synthetic/test authorization through the same production contracts; production authorization logic has no test bypass.

The purposes describe allowed uses, not the name of a particular detector. The owner's background-exclusion request explicitly permits face/person detection as exclusion signals. Apply this capability matrix:

| Active purpose | Allowed automatic stages and review | Artifacts/controls unavailable under this purpose alone |
| --- | --- | --- |
| Detection/crop-preview review only | Normalization, YuNet face geometry, face-region correction, explicit crop/profile review and crop previews | Person detector, person segmentation, exclusion-mask generation/review |
| Person-exclusion review only | Normalization, YuNet face geometry as an exclusion signal, person detection, segmentation and exclusion correction | Crop previews/library, crop acceptance and region-profile labels |
| Both | Union of the two independently authorized branches | Artwork/export and optional identity grouping still require their own later scope |
| Neither | Metadata/status and minimal audit records only | New image previews, analysis and sensitive review payloads |

A neutral normalized preview/RGB working input and unlabeled face geometry may have independent purpose-use references when both branches need them. Crop labels/reviews/renders belong only to the crop branch; masks/exclusion edits belong only to the exclusion branch. Public API projections and media references check the requested purpose, not simply whether some authorization exists. A combined batch may share computation but must publish these separate purpose-owned references; it cannot turn crop-only authorization into person analysis.

Revoking/expiring either purpose invalidates any in-flight combined attempt so it cannot publish stale results. Stop its workers, revoke/redact only the ended branch's sensitive references/review payloads, and reconcile shared neutral files/geometry under the independently live purpose pins. Continue remaining authorized work explicitly from its checkpoints and remaining budget. Retain another purpose's valid review basis without exposing the revoked branch through it. Revoking both removes all derived-use references; original retention still follows contribution withdrawal. Regranting a purpose cannot replay a deleted sensitive payload or revive an old denied media URL.

The static app shell contains no private content. Keep the entered Bearer credential in memory only, clear it on logout/reload, and use authenticated same-origin `fetch` for JSON and image bytes. Preview images use revocable browser Blob URLs; no token in a URL, localStorage, logs or image metadata. Avoid cookie/session authentication changes in this milestone. Serve production assets locally, with no external scripts, fonts, analytics or model-CDN requests.

Validate Host against the configured numeric loopback origin/port and reject cross-origin mutation requests when Origin is present; preserve no permissive CORS. Use restrictive CSP, frame protection, no-store on private responses, nosniff and no-referrer. Render contributor text as text, never HTML. Access to preview/crop/mask bytes is by opaque **entry-scoped derivative reference**, with current contribution/purpose checks, never by a bare shared-blob hash or filesystem path. Do not expose originals or arbitrary resize/crop query endpoints.

Show model/provenance detail in an optional inspection panel, leaving ordinary review controls about regions and review decisions. Browser logout/withdrawal notifications clear displayed private blobs; reconnect refreshes authorization before reuse. A server cannot erase pixels a client has already received, so do not claim that withdrawal remotely deletes prior screenshots or downloaded browser memory.

## Jobs, containment and capacity

Keep imports independent. Proposed analysis defaults: one active analysis/render job, four queued jobs per studio; one image at a time, with per-entry checkpoints within a selected-entry batch. Import retains its existing one-active/four-queued policy. Analysis normalization/inference/rendering share their lane so these stages do not run at full concurrency together. A blocked render does not block reading a saved review or existing eligible preview.

| Proposed operating limit | Value |
| --- | --- |
| Native normalization/vision/render worker | 2,147,483,648 bytes hard memory; MemorySwapMax=0 |
| CPU / process count | One CPU equivalent per worker; TasksMax=32; native thread pools explicitly bounded |
| Private tmpfs | 67,108,864 bytes |
| Per-image automatic processing budget | 120,000 ms total across normalization, inference and initial derivatives; measured within worker stage deadlines |
| Batch execution budget | 3,600,000 ms excluding queued/offline time after confirmed stop |
| Automatic retries | At most two transient retries per entry; corrupt/deterministic model/input errors do not loop |
| Face/person proposals | At most 256 of each per image; hitting a cap is explicit incomplete output |
| Materialized crop previews | At most 64 per image, <=524,288 bytes each; extra detected regions remain visible and reviewable |
| Display preview / thumbnail | <=2,097,152 / 131,072 bytes |
| Derived-file quota | Separate default 21,474,836,480 bytes (20 GiB), including reservations and unpublished/private temporary files |
| Initial per-image staging reservation | 67,108,864 bytes; release only through durable publication/deletion |

These are proposed containment/admission budgets, not published model minima or throughput promises. The existing 8-vCPU/16-GiB studio estimate remains an evaluation starting point; no GPU allocation is required by the design. Measure actual high-water memory and latency for the pinned stack. If a permitted image cannot finish within a budget, retain an explicit failure/manual-review outcome.

Keep original (80 GiB default), intake (10 GiB default) and derivative accounting distinct, while their shared-filesystem admission includes all outstanding reservations plus the existing 1,073,741,824-byte headroom. Do not assume compression or reuse to admit staging. Never evict an original or silently discard an accepted review to satisfy derived capacity; return waiting-capacity and permit explicit deletion of superseded derived runs that are not a review basis or active dependency.

Reuse the Linux systemd/cgroup-v2/bubblewrap boundary: read-only exact input/runtime/model binds, no network/GPU devices/home/database/credentials, cleared environment and verified actual controls/namespaces before processing. Python adds trusted read-only runtime files, not a general command or plugin endpoint. Persist worker identity before launch. Shutdown/recovery confirms old units/cgroups stopped before releasing pins, files or charges.

Extend the bounded worker protocol with typed analysis ownership and bounded batches/frames: <=16,384 control bytes and <=65,536 binary bytes per frame. Total results, RGB/mask sizes and output types must match the requested operation. Stream regions instead of assembling an oversized control message. A mask grid is <=1,280x1,280 uint8; its dimensions/length/categories/checksum are validated. Do not serialize unbounded floating-point confidence maps into the API.

Execution accounting must retain the import review fix: stop confirmation and elapsed accounting commit together, already stopped workers do not consume subsequent outage, potentially surviving workers are conservatively bounded by their enforced remaining budget. Budget exhaustion and manual cancellation retain saved review revisions and report per-entry remaining work. A new explicit continuation uses completed checkpoints; it cannot silently reset retries or rewrite accepted edits.

For a batch that cannot finish within one hour, the operator may explicitly start a new continuation job containing only unfinished eligible entries. It has a new clearly displayed batch budget, not a reset of the old job. Successful entry runs/reviews are reused; automatic retry allowances for an unchanged entry/result fingerprint are not replenished. An explicitly requested manual retry remains distinguishable from an automatic retry. A large submission therefore need not be uploaded again merely because its first analysis batch exhausted its budget.

## Records, publication and lifecycle

Add explicit records for pilot authorizations, analysis jobs/attempts/workers, preprocessing identity, immutable per-entry machine runs, derivative files/references, source/job/read pins, append-only region/exclusion review revisions and idempotent action results. Exact SQL/type/module names remain for the builder; the ownership and behavior below are binding.

- A machine run is scoped to an entry plus source hash, preprocessing transform, result fingerprint and attempt. Reuse an identical run within that entry; initial cross-contribution result reuse is deferred. Original-byte deduplication still preserves independent contribution contexts.
- Region UUIDs belong to an immutable run or explicit manual review addition. Keep per-region proposal/accepted/excluded state, crop geometry, optional explicitly assigned profile reference and the proposal/review basis. Keep exclusion-review status and mask/edit history separately from crop acceptance.
- Expected revisions and UUID operation/request keys protect edits. Stale saves conflict; old-key replay returns the original accepted result. Withdrawal/authorization denial is checked before replaying sensitive payloads. New analysis cannot overwrite a source declaration, region review or profile label.
- Save review geometry/history transactionally. Rendering is a separate derived generation: expose its pending/current/failed state, and publish a crop as current only if source authorization, basis and review revision still agree. If render admission is full, keep the saved review and a single desired generation per entry; show pending capacity and support explicit retry without creating unlimited runnable jobs.
- Stage generated bytes under opaque IDs with length/hash checks and fsync. Publish file intents and entry-scoped references transactionally after workers stop. Preserve intents and charges across rename/commit failures. Existing shared-blob guards and pins apply to original reads as well as last-reference cleanup.
- Source withdrawal or relevant purpose revocation first denies new reads/jobs/review publication, invalidates active attempts and revokes affected derived references. Then stop workers, terminate API streams, remove private RGB/candidates/unshared derivatives and redact that contribution's sensitive review payloads. Minimal IDs/counts/request digests/times remain. Expiry is enforced on access/admission and swept for cleanup. Do not depend on a periodic sweep for immediate access denial.
- Preserve another independently live contribution's originals/derived references and declarations. Release storage charges only after required file deletion/fsync and confirmed worker/read cleanup. Unknown/corrupt files stop admission for operator repair; never replace them silently. Cleanup remains retryable after process death or filesystem failure.
- Treat user-authored crop/exclusion decisions as retained metadata until withdrawal. An analysis run used as their basis is pinned; deleting a superseded unreferenced machine run cannot delete the current accepted review. The UI must show dependency-based deletion conflicts clearly.

General original expiry, participant-facing withdrawal, backup expiry and deletion-preserving restore remain roadmap operating gates. This milestone extends the existing operator contribution-withdrawal contract to all new artifacts; it does not claim those later controls are complete.

## Operator API boundary

Expose capability/model inventory, eligible paginated entries, pilot authorization/revocation, analysis start/status/retry/cancel, entry-scoped previews/crops/mask representations, and revisioned region/exclusion review. JSON mutations keep the existing 16,384-byte/5-second reader and UUID keys. Large brush edits use bounded, ordered idempotent chunks that remain a private draft until a final expected-revision save; do not increase all JSON limits or accept arbitrary files as a review body.

The implementation plan must specify exact routes/DTOs, binary media types/length limits, chunk/count/vertex limits and draft expiry. It must keep image serving behind authentication/authorization/pins; reject arbitrary paths, unsupported transforms, unknown fields, non-finite/out-of-bounds geometry and stale bases. A disappeared/revoked contribution cannot be recovered by an old preview URL or action key.

## Evaluation and acceptance

Keep technical acceptance and studio quality assessment visibly separate. Technical acceptance can use synthetic geometry, licensed detector fixtures and actual model/runtime executions. If representative authorized studio samples are unavailable, ship only a clearly labelled evaluation pilot; model quality and general studio use remain pending, without inventing recall/coverage claims.

Prepare an annotation/evaluation manifest scoped to the private studio workspace; annotations do not need person identities. Measure face/person region precision/recall by face size, pose, occlusion, costumes/makeup, group size and image quality; crop acceptance/manual correction rates; missed-person pixels/regions and excessive masking; per-stage/end-to-end latency, peak process-tree memory, disk growth, queue completion and interruption recovery. Record sample counts and dataset/model/runtime/preprocessing versions. Benchmark YuNet and the MediaPipe face comparator on the same authorized split. Choose quality thresholds only from measured results and studio acceptance; mobile benchmark numbers are not studio throughput.

Required technical demonstrations:

- All eight orientations, mirrored/non-square images, source/preview/model coordinate round-trips, edge/invalid rectangles and mask scaling. Derived previews contain no contributor EXIF/GPS; original bytes remain identical.
- Real YuNet/person/segmentation inference under actual containment; malformed outputs, oversized frames, native OOM/time limits and no GPU/network/credential/database access fail safely. Missing assets or model changes never trigger a fallback or silent result reuse.
- Face misses/false detections, zero detections, capped results and segmentation failure remain editable and explicitly unresolved. Multi-person images never inherit a single profile for every region. A baseline containing people follows the same exclusion workflow.
- Browser correction, drawing/brush edit, zoom/pan, keyboard operation, stale concurrent saves, old-key replay, logout/reload, restart and reprocessing preserve the intended revisions and clearly display pending crop rendering.
- Authentication before lookup/media reading, guessed derivative IDs, cross-origin/Host attacks, arbitrary crop requests, contributor-text injection, token leakage and browser-cache behavior. Production assets use local dependencies only.
- Withdrawal/revocation/expiry during normalize/infer/render/preview streaming, each single-purpose grant and partial revocation of a combined run, shared originals across photographers, last-reference deletion, failed unlink/fsync, and SIGKILL at derivative write/promotion/reference commit. No late result/old URL/key restores access or removes another live contribution/purpose; pending cleanup keeps accurate charges.
- Existing studio import/intake, quota/lease/retention and extension regressions; actual browser checks and model quality/throughput are recorded as performed or pending, never inferred from unit tests.

## Delivery and builder latitude

This is a project spanning runtime packaging/evaluation, derived storage/lifecycle, resumable analysis, revisioned region review and authenticated visual review. Deliver it in that dependency order in one detailed plan; keep implementation native/direct with one final independent branch review, following the owner's preserved execution preference.

The builder settles exact package/model pins, initial detection/mask numerical thresholds, module/SQL/route names, brush-chunk representation, queue fairness, pinned artifact layout, test-fixture packaging and visual styling within these contracts. Record each choice as an engineering default with evidence. Do not change the selected model families, move processing to an outside provider, add automatic identity grouping, expand rollout scope or weaken containment as an implementation convenience.

No product code, dependencies, model assets, browser server or production material is changed by writing this design. The owner approved the checked design and the detailed implementation plan is ready for review.

## Builder check and approved engineering calls

One fresh builder check found a single planning ambiguity: the independent stage/artifact permissions when only one pilot purpose is active or later ends. The capability matrix above resolves it using the owner's existing face/person-exclusion intent and explicit per-purpose references. No new owner-only question was required. The check did not evaluate code or model quality.

Calls approved with this design: dedicated Python 3.12 CPU runtime; YuNet's OpenCV-4-compatible export as the initial candidate; EfficientDet-Lite0 person boxes and SelfieMulticlass masks; the separate pilot-purpose matrix; entry-scoped derived results with no initial cross-contribution analysis reuse; memory/queue/output/20-GiB derived-quota budgets; immutable manual reviews; bounded low-resolution previews; explicit continuation for oversized analysis batches; local Bearer-authenticated React review with no original download/export. Exact artifact/runtime pins are recorded in the implementation plan. Runtime compatibility, resource use and model quality require implementation-time measurements; representative studio-quality acceptance remains pending.
