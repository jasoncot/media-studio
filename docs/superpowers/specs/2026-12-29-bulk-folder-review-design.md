# Bulk approval and folder identity review

Status: proposed design; implementation requires operator approval.

## Intent and agreed scope

The completed archive has good face detections and exclusion masks, but reviewing roughly 17,000 images individually is impractical. The operator wants to approve all detections or detections above a chosen score, approve exclusion masks in bulk, and identify people through a folder contact sheet. Username folders provide context, not proof that every face is the same person. A folder can contain several people, and a photo can contain several faces that belong to different identities.

The operator chose actions scoped to the current batch or folder, with an optional saved preset. Saving a preset does not execute it on later imports. No archive approvals, labels, permission changes or model jobs are performed while preparing this design.

## Approaches and recommendation

Two arrangements fit: separate bulk-approval and folder-identity pages, or one folder workspace with the same approval actions also available at batch level. The recommended integrated workspace keeps the selection, exceptions and corrections in one place and directly supports the requested folder workflow. Existing single-image editors remain available for detailed corrections. Splitting these into unrelated tools would add navigation without changing the underlying review requirements.

This recommendation is the builder's call, pending approval of this document. Implement bulk approvals first, then the folder contact sheet and identity selection, as stages of this one design. These stages are implementation order, not a reduction of the requested scope.

## Existing behavior and findings

- Face proposals already contain detector scores and retain their source image and analysis run. The score estimates face detection; it is not an identity-match probability or a calibrated guarantee that a crop is well framed.
- Successful zero-face results already bypass manual face confirmation. They remain available to scene processing and the image collection.
- The final automatic exclusion mask explicitly fills detected face and person boxes, then expands the result. Overlap with a detected face is therefore not independent corroboration. Do not use that overlap to increase confidence or qualify a detection. An independent segmentation-overlap check would require retaining separate evidence; that is outside the first implementation and must not trigger an archive reanalysis here.
- Masks currently use binary category output, without a persisted mask-confidence percentage. Bulk mask approval has no invented percentage threshold.
- Current crop queues largely treat any saved crop review as an image-level review. Partial score-based acceptance needs explicit coverage so a high-scoring face cannot hide another pending face in the same photo.
- Existing reviews have immutable revisions and render intents. Exclusion approval currently includes an assertion that the full image was individually reviewed. Bulk acceptance needs its own provenance and must not manufacture that assertion.
- Current automatic face-group tools depend on embeddings. Folder-based human identity assignment must also work when the recognition model or an embedding is unavailable.

A preliminary read-only scan of latest stored analyses found 16,170 face detections, including 15,338 with detector score at least 0.82. This is an indicative score distribution across stored analyses, not an eligible-action count: current authorization, review state, overrides and scope must be resolved before any action.

## Operator workflow

### Bulk face approval

At batch level or inside a folder, offer **Approve faces above score** with an initial proposed threshold of **82%**, adjustable by the operator, and a separate **Approve all detected faces** action. Display this as detector score, not identity confidence. Threshold comparison uses the stored value, inclusive of the cutoff, rather than a rounded display percentage.

Before execution, show a preview of images/faces that will change, faces that will remain pending and items skipped because they have existing human decisions, changed bases, failed/incomplete analysis or unavailable media. The preview is scoped to the chosen batch/folder and its current filters. Approval uses the existing proposed crop geometry; it does not assign an identity.

Apply score rules per face. In a photo containing an 88% face and a 64% face, approving at 82% accepts the first and leaves the second pending. The image stays in a review queue until all relevant proposals are resolved. Lower-scoring faces are not silently marked false or discarded. Successful zero-face behavior is preserved. Approve-all explicitly accepts all remaining eligible detected faces in the selected scope, regardless of score; failed/incomplete analysis is still skipped.

Existing human accept/reject/geometry/identity decisions are preserved by default. Bulk approval is not a way to restore a rejected false positive or to replace an edited crop. Corrections remain possible in the detailed editor. Flags such as a box touching an image edge remain visible; the detector cutoff does not assert perfect crop framing.

Presets store the selected face-approval rule and optional mask-approval choice. They are chosen and previewed for each later batch/folder. Saving one does not start a watcher or automatically change future imports, and folder names never automatically assign identities.

### Folder identity contact sheet

Add a folder browser scoped to an import/batch. Group using retained archive paths, with exact path boundaries, stable folder keys and explicit root-folder handling. Identical folder names in different imports are separate contexts. Show immediate folders with a deliberate **Include subfolders** option, off by default; prevent substring matches such as `alex` including `alexandra`.

Opening a folder shows paged image thumbnails with face overlays and individual face selectors. It includes faces awaiting confirmation as well as already accepted faces, and shows previously assigned faces and exception counts. Users can open a larger preview or the existing editor for ambiguous images.

Choose an existing identity/model through a searchable selector, or create an unnamed identity to label later. The folder name can appear as a contextual hint; creating or selecting an identity is an explicit operator action. A model/identity may span multiple folders. One folder can be reviewed repeatedly for different identities.

For an initial selection suggestion, check the unassigned eligible face in single-face photos. In multi-face photos, start with no faces selected for the chosen identity and flag those photos for per-face choice. This default is the builder's proposal: it reduces work for the common single-person folder while avoiding assigning every person in a group photo to one identity. Selection suggestions are drafts, never saved identity claims. They respect the threshold preset if one is active; lower-score faces can be selected explicitly after inspection.

The operator can select/deselect individual faces, select a range of photos, select all eligible candidates across the current filtered folder (not merely the visible page), or clear the selection. Each face has its own identity state. Assigning one face does not label the whole image or its other faces.

**Confirm selected faces as this identity** saves the selected human assertions together. If selected faces are still unconfirmed detections, the action explicitly confirms those selected faces as part of the same reviewed operation; it does not approve other faces in those images. Show counts before committing. The identity can remain unnamed. A second pass assigns other faces to another identity without altering the first pass.

Distinguish three outcomes:

- **Not selected:** unchanged; still a valid candidate for another pass or identity. It retains its original folder/image metadata.
- **Not this identity:** an explicit persistent exception to this identity, retained with source-folder provenance and honored by future selection suggestions and matching. This does not reject the face or delete its image.
- **Not a face:** reject that detector proposal through the existing correction path; preserve its decision history.

Provide a folder exception view showing unassigned faces, faces assigned to other identities and explicit exclusions. The source-folder connection is always retained. Existing human identity assignments are never overwritten by a bulk action; reassignment is an explicit correction with a conflict preview.

### Bulk exclusion-mask approval

Offer **Approve proposed exclusion masks** for the selected batch/folder or selected photos. The preview includes accepted/skipped counts and examples; all original masks remain accessible for inspection. Only successful, current, available proposals qualify. Skip existing human edits/approvals and incomplete or missing masks. Do not infer mask quality from a face score.

Record that the operator accepted the proposed masks in bulk. Show **Bulk approved**, not **Individually reviewed**. Preserve the existing single-image full-image acknowledgement for genuinely individual reviews. Bulk acceptance must make approved masks usable for the same downstream operator-approved processing, with their method visible.

Any approved mask can subsequently be edited, restored, marked for attention or approved again in the existing editor. Save a new revision and render only affected outputs; preserve the original automatic proposal and prior approval history. Editing supersedes the prior approval for that exact revision until the new revision is explicitly accepted. Approving a new analysis never silently replaces a saved mask edit.

## Domain and integration contract

### Approval coverage and provenance

Extend revisioned review data to distinguish per-face pending/accepted/rejected coverage and approval provenance (`individual`, `bulk_all`, `score_rule`, or `folder_identity`). Store action ID, operator/session actor as supported by current authentication, timestamp, rule/preset version and exact prepared/run/proposal basis. Snapshot the cutoff used by each action even if the preset changes later.

Keep historical individual reviews' established completed status. Do not retroactively reopen every legacy review because older snapshots lack partial-coverage metadata. New partial approvals explicitly track unresolved proposals, and queue counts distinguish images from faces. Bulk operations do not reduce an existing human decision to a weaker machine/rule decision.

For masks, represent acceptance separately from full-image-review attestation. The existing `reviewedMaskReady` remains specific to individual full-image review; add an approval-ready projection covering either valid individual or valid bulk acceptance of the current revision once rendering is ready. Update the app and downstream consumers that need operator-approved masks to use that projection while retaining the method. A saved draft or a pending render is never advertised as a usable approved mask.

### Identity independent of recognition availability

A human identity membership is a first-class annotation tied to an accepted face occurrence, its prepared/run/review basis and a stable identity key. It cannot require an embedding row or a matching suggestion. Named and unnamed identities have the same membership behavior. Reuse the existing identity/group key space or provide an explicit canonical mapping to it; do not create two competing identities for the same human-reviewed group.

Where eligible embeddings already exist, explicit human identity assertions become trusted reviewed evidence subject to the existing quality and permission checks. Otherwise, show recognition as pending/unavailable and retain the manual identity immediately. Later extraction attaches eligible evidence to that same canonical identity. It must not replace the human label or mint a conflicting duplicate group. Score-rule face acceptance alone supplies no trusted identity claim. Ambiguous, clipped or unsuitable faces can remain assigned by a person without becoming automatic matching targets.

Respect existing studio-wide grants and per-person eligibility. Previously granted permission persists; these controls do not ask for a new global consent decision or expand a grant. Folder membership does not grant permission. Withdrawal/revocation must invalidate the affected annotations/projections/recognition evidence under the existing lifecycle rules while retaining only the permitted audit/provenance metadata.

### Bulk execution, corrections and scale

Use authenticated, idempotent, durable server-side bulk actions. Preview freezes the selected occurrence IDs, scope, preset/rule and expected revisions; execution rechecks authorization and basis before each bounded chunk. Newly arriving analyses or images are not silently included after preview. Changed, revoked, withdrawn or independently edited items are skipped with specific reasons and an inspectable result list. Never use a wildcard update or overwrite newer human revisions.

Process in bounded chunks with persisted progress and stable per-item idempotency keys. Show accepted, skipped, conflicted and remaining counts. Resume safely after reconnect/restart without duplicate approvals, memberships or renders; the operation continues while the browser is closed. Cancellation stops remaining items and keeps already committed results. Individual items are atomic; a mixed-result action reports partial completion truthfully.

Rendering uses existing desired-render intents, worker isolation, queue backpressure, concurrency and CPU/resource budgets. Do not enqueue 17,000 native jobs at once. Persist pending work and admit render jobs gradually; the UI distinguishes approval recorded from derived output ready. Human identity assignments and review acceptance remain durable while rendering or recognition waits for capacity.

Provide **Undo this bulk action** and per-item corrections. Undo appends compensating revisions only where that action still owns the current decision, leaving intervening manual work untouched and reporting conflicts. It restores prior state and related approval provenance instead of deleting history. Permission checks apply to undo too.

The folder gallery uses purpose-authorized thumbnails/previews, bounded paging and visible-image loading; never download originals or all archive thumbnails at once. Preserve the recent collection-query storage fix: archive-sized temporary SQL sorts and materializations must not return. Work on metadata snapshots rather than holding all full-image reports or media in browser/API memory.

## Verification and delivery

1. Domain/schema and projections: per-face partial acceptance, approval methods, current-basis rules, independent human identity membership, legacy migration and lifecycle cleanup.
2. Bulk preview/execution/progress/cancel/undo with score and all-face actions, plus mask acceptance and bounded render admission.
3. Batch/folder navigation, paged contact sheet, selection/exceptions, unnamed/named identity assignment and model selectors.
4. Presets, correction paths and recognition integration, followed by end-to-end/scale acceptance on synthetic data and read-only preview of the existing archive.

Verify: 0.8199 vs 0.82 boundaries; mixed-score multi-face photos; no-face results; failed/incomplete runs; saved manual edits/rejections; cross-page selection; multiple identities per folder/photo; repeated usernames across batches; folder boundaries and subfolders; unnamed identities without embeddings; later attachment of embeddings without duplicate identities; explicit negative identity exceptions; pending rendering; no synthetic full-image attestation; stale revisions; revocation/withdrawal; retries/crashes/cancellation; undo after intervening edits; constrained SQLite temp storage and 20,000-photo scale. Run normal Node/UI/browser typechecks, lint, server/UI/Python tests and build, plus relevant browser/worker checks supported by the host. Record unperformed live checks as pending.

Do not apply the policy to the live archive during development. First provide a scoped read-only preview and deploy a reviewed implementation. The operator can then apply it to this batch without rerunning face/person detection solely to approve existing proposals.

## Decisions left to the builder

Choose schema/table names and DTO details, UI styling, default page size, thumbnail virtualization technique, chunk size and render-admission limits consistent with existing constraints. The 82% initial cutoff, single-face selection suggestion and subfolders-off behavior are proposed defaults, not measurements proving accuracy. No identity-confidence percentage or independent mask-overlap score is invented. This design does not include GPU implementation, automatic cross-studio lookup or automatic policy application to future imports.
