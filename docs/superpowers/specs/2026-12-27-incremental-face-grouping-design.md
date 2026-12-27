# Incremental face confirmation and studio grouping

**Status:** Approved by owner, 27 December 2026. Implementation defaults: unknown per-face permission waits for eligibility review; avoid incorrect group merges even when that increases manual review.

## Intent

Reduce image-by-image face review. A complete analysis with no faces advances directly to later scene analysis. Clear face detections enter a studio-local recognition loop, including anonymous groups that can be named later. Operators review uncertain detections and uncertain matches. The owner says the existing archive has permission for studio-wide face matching; the service must record and enforce that evidence before running this new purpose.

## Approaches

1. **Use the detector score alone.** Fast, but a face-presence score neither measures box quality nor establishes identity. Rejected.
2. **Incremental, separate recognition pass.** Assess face visibility and crop quality, then compare a permitted embedding to existing studio-local groups. High-confidence results advance; uncertain results wait for review. Recommended because it supports the requested feedback loop while keeping detection and identity decisions distinct.
3. **Recluster the complete archive after each batch.** Easier to reason about globally, but slow to update and prone to changing established groups without an explicit review. Keep periodic reconciliation as a later maintenance option.

## Processing contract

- A complete, successful face analysis with zero regions is auto-confirmed for the face pass. It creates no face crop or embedding and does not consume a manual confirmation. It stays available to the independent scene branch. An incomplete or failed face analysis never qualifies. A reviewer can still add a missed face manually.
- Each detected region has three separate assessments: detector score (face presence), crop suitability (framing, size, blur, occlusion and edge clipping), and identity similarity to eligible targets. The existing YuNet score is only the first of these. Calibrate the other assessments on authorized studio examples before turning on automatic acceptance; until then, route uncertain cases to review. Keep model version, thresholds, inputs and decisions as provenance.
- A high-quality region is automatically accepted as a face crop. Compute its embedding only under a new, explicit studio-wide grouping grant. Match against eligible, current studio-local targets. A strong unique match joins that group. Ambiguous matches go to review. A strong crop with no match starts a provisional anonymous group and becomes a reference for later faces.
- A group may carry a reviewer-assigned model/profile label. Automatic association with that label requires a separately calibrated, high-confidence match to trusted references; an automatic match never overwrites a human correction. Provisional groups and their counts are visibly distinct from reviewed groups. Automatic references may expand an anonymous group only while their provenance and quality remain valid, with safeguards against a chain of weak matches promoting itself.
- Operators can reject a false face, adjust its crop, accept or reject a match, merge or split groups, and assign or change a model label later. Corrections supersede related automatic decisions and trigger bounded re-evaluation of affected associations, with an audit trail.
- Provide a simple pair-review step showing two permitted face crops and asking “Same person,” “Different people,” or “Unsure.” Names are unnecessary. Store those answers as evaluation evidence separate from production group membership, sample difficult and ordinary pairs, and report measured false joins and missed joins before enabling automatic decisions.

## Boundaries and lifecycle

- Add grouping as a separate optional, purpose-scoped branch; existing crop and exclusion permissions do not imply it. Record the owner-provided permission evidence in the service before admitting the current archive. Eligible inputs are directly contributed images from this studio only. No external lookup or cross-studio index is used.
- Grouping permission must be attributable to each visible person. If an image may mix permitted and unpermitted people, no embedding is computed for an uncertain region until an operator marks that face eligible. A submission-wide assertion may cover every visible person only when its evidence says so explicitly.
- Run version-pinned recognition and quality models in the existing isolated worker boundary. Keep embeddings and candidate indexes private and purpose-scoped. Reprocessing preserves explicit reviews and makes new machine decisions versioned. Revocation or withdrawal blocks further matching and invalidates affected embeddings, memberships, indexes and counts; the other authorized image uses continue independently.
- A newly built image must not silently replace the runtime used by interrupted analysis jobs. Deployment and archive migration remain separate from this feature design.

## Delivery and evidence

1. Ship the zero-face queue behavior and clear detector-score wording.
2. Add grouping permission evidence, private data model and review corrections.
3. Select and pin a local recognition/quality implementation, evaluate it with representative authorized faces (including costume, makeup, profile, partial views and multiple people), and establish false-match and missed-match thresholds. Prefer fewer incorrect merges even at the cost of more manual review. Keep automatic identity association off until the evaluation meets those thresholds.
4. Add incremental jobs, anonymous groups, trusted reference rules and the operator review queue. Verify cross-submission scope, restart/retry, withdrawal cleanup, and a run against a copied archive before enabling it on the live volume.

**Open implementation choice:** Exact model weights and numerical thresholds require the evaluation in step 3; the design does not treat YuNet's score as an identity confidence value.
