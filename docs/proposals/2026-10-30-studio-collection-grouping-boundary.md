# Studio collection grouping: architectural boundary

**Discussion addendum — 30 October 2026**

Companion to the [studio image intake and mosaic proposal](2026-10-30-studio-image-processing-proposal.md). This document identifies where an optional person-grouping capability would fit. It does not select a matching model, set matching thresholds, provide matching algorithms, or implement code.

## Clarified scope

The project owner wants metadata associations for appearances believed to show the same person within directly contributed studio image collections. The intended outputs are person-group browsing and an estimate of the number of distinct participants, including images with different costumes and makeup.

Photographers may contribute separate ZIPs, and participants may appear across photographers, projects, and sets. **The grouping scope is therefore all eligible submitted collections within one studio deployment**, rather than a single ZIP, photographer, set, or project. A group may be referenced from several submissions without merging the submissions themselves.

This is biometric comparison even if group identifiers are pseudonyms and the service does not know legal names. The proposed feature requires participant opt-in specifically covering this studio-wide grouping purpose. Consent to artwork production or an upload from a photographer does not, by itself, authorize grouping. Contributions whose participant permissions are unconfirmed remain outside the automated grouping workflow.

Chat Bridge captures, public-platform profile collection, external face-search services, and other studios' collections are outside this module's input boundary. Studio submission provenance and permission eligibility govern admission; an identical file hash is not permission to include a capture from another source.

## Placement in the architecture

Keep the capability in the proposed studio media service as a **separate optional analysis branch**, rather than placing identity decisions inside the face detector, background comparator, archive importer, or catalog subject resolver.

| Boundary | Architectural responsibility |
| --- | --- |
| Submission intake | Preserve original bytes, photographer/source credits, submission membership, and participant-purpose declarations |
| Eligibility check | Admit only directly contributed assets with permission covering studio-wide grouping; keep the feature disabled for other assets |
| Normalized media and detected regions | Supply versioned image-region references to permitted analysis jobs; detection itself supplies no identity verdict |
| Optional collection-grouping module | Propose associations among eligible appearances within that studio; retain uncertainty and processing provenance |
| Review and metadata service | Allow reviewers to accept, reject, merge, split, or leave associations unresolved; preserve the history of those decisions |
| Browsing and reporting | Query authorized images by reviewed or tentative group and expose clearly qualified group counts |

Run the optional branch after validated decoding, orientation normalization, and the required region detection. Publish its proposals through the review/metadata service before those proposals can affect reviewed person tags. The crop, mosaic, and background-comparison branches continue independently.

The module receives only the studio's eligible submission scope. It has no route for querying Chat Bridge capture history or another studio's data. Background matches, photographer identity, clothing, and shared set labels must not establish person-group membership.

## Metadata responsibilities

The proposed metadata layer needs:

- A persistent **studio-local person-group reference** usable across that studio's submitted collections.
- Membership linking a group to a particular appearance or image region, rather than assuming every face in an image is the same participant.
- A state distinguishing proposed, reviewer-accepted, rejected, and unresolved associations, with source and review provenance.
- Separate uploader-declared profile labels and reviewer decisions. A machine proposal does not overwrite either.
- Original photographer credit, source submission, and image-use permissions preserved independently of grouping.
- Versioned review history for merges and splits, so staff can correct mistakes without silently losing earlier decisions.

Store these associations as managed metadata; originals remain immutable. Any optional metadata export needs its own authorization and should carry only the permitted group labels and review status. Internal comparison artifacts do not belong in ordinary public image metadata or artwork exports.

The grouping module must not turn a pseudonymous group into a discovered legal identity or a platform account. Linking an approved group to a studio-supplied profile remains a separate explicit metadata action.

## Counts and browsing

Show **reviewed person groups**, **tentative groups**, and **unassigned appearances** separately. Do not present the raw number of machine-generated groups as an exact count of unique individuals. Candidate groups can require merging or splitting; disguises, makeup, image quality, and incomplete views must be represented in the evaluation collection rather than assumed to work.

Browsing may filter a group across photographer, submission, project, and declared set. A studio-wide group reference must not bypass asset permissions: users see only images and counts they are entitled to access. Studio-wide totals require the corresponding studio-wide access.

Reprocessing may add proposals but must not silently replace accepted tags or group references. Reviewers need a way to correct both false merges and false splits, and reports must update after those corrections.

## Lifecycle and delivery boundary

Keep this module optional and purpose-scoped. Declining or withdrawing grouping permission does not require giving up the separate non-biometric import and artwork workflow where those uses remain authorized.

Participant withdrawal must block new grouping jobs for affected assets and remove or invalidate the affected comparison artifacts, group memberships, indexes, and cached counts. Retention and restoration procedures must preserve those decisions. Any remaining authorized use of an original image is handled separately through its existing permission records.

The implementation specification would need to define permission evidence, evaluation data, review roles, acceptable errors, processing capacity, and retention. Existing face-detection and background-comparison hardware estimates do not establish the cost or accuracy of this additional module.

For this proposal, the reserved boundary is the optional studio-only analysis branch and its reviewed metadata outputs. A detailed biometric implementation plan or model selection is separate work; no application code, model, or biometric data store has been created.
