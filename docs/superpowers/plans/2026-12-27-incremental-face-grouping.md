# Incremental Face Grouping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Advance complete zero-face images automatically, then form and label studio-local face groups with automatic decisions only when separately measured confidence and permission gates pass.

**Architecture:** Keep detection, crop quality, and identity similarity separate. Add a purpose-scoped recognition branch with immutable decision provenance, provisional anonymous groups, conservative automatic matching, and operator corrections. Run recognition inside the existing contained worker boundary; keep the current service and runtime available while evaluating the new build.

**Tech Stack:** Node 24, TypeScript, SQLite, React, Python 3.12, OpenCV, Docker.

**Spec:** [Incremental face confirmation and studio grouping](../specs/2026-12-27-incremental-face-grouping-design.md)

## Global Constraints

- Current `crop_review` and `exclusion_review` grants do not authorize studio-wide grouping. Record explicit participant grouping evidence before embedding any appearance.
- A face with unknown permission is ineligible until an operator marks it eligible. Prefer avoiding incorrect merges over reducing manual review.
- Detector score, crop quality, and identity similarity are separate values. Never label detector score as identity confidence.
- Keep recognition local to one studio and the existing isolated worker runtime. Preserve old job runtimes and volume state through migration.
- Automatic matching stays disabled until a representative authorized evaluation sets and meets documented thresholds.

## Review Focus

- Multi-person photo with mixed permission: the unapproved face yields no embedding or group membership (Task 2).
- One wrong early anonymous match: automatic references cannot transitively merge unrelated groups (Task 4).
- Near-tie to two groups: result stays unresolved rather than choosing a profile (Task 4).
- Reprocessing after a reviewer correction: corrected identity and crop remain authoritative (Task 5).
- Withdrawal during an active match: no embedding, index entry or group membership remains usable (Task 6).

---

### Task 1: Zero-face review projection

**Files:** `src/analysis/reviewQueue.ts`, `src/analysis/analysisReports.ts`, `shared/analysisDtos.ts`, `ui/src/{CollectionList,CropEditor}.tsx`, focused tests.

**Interfaces:** `AvailableEntryAnalysis.autoConfirmed: boolean`; `EntryListItem.autoConfirmed?: boolean`.

- [x] Show complete, reason-free, zero-face runs as auto-confirmed in Reviewed and omit them from Ready without creating a `crop_reviews` row.
- [x] Keep incomplete runs in Ready, preserve manual crop entry, and show a next-image action without a redundant save.
- [x] Run focused report and UI tests; record live archive check pending.

### Task 2: Eligibility and permission evidence

**Files:** `src/storage/migrations.ts`, `src/analysis/pilotAuthorizations.ts`, `src/analysis/analysisTypes.ts`, `src/http/analysisRoutes.ts`, `shared/analysisDtos.ts`, focused API tests.

**Interfaces:** `GroupingEligibility` keyed by entry and face-region ID, with evidence reference, permission generation, status (`eligible | ineligible | unknown`), and immutable decision source. `requireGroupingEligibility(entryId, regionId)` admits only current eligible appearances.

- [x] Write failing tests for explicit eligibility, mixed-permission images, stale generations, and withdrawal.
- [x] Add the scoped evidence schema, API and authorization guard; do not infer consent from crop or exclusion grants.
- [x] Run focused tests and commit these files only.

### Task 3: Local recognition candidate and measured gates

**Files:** `runtime/models.lock.json`, `runtime/NOTICE.md`, `python/studio_vision/`, `scripts/provision-analysis-runtime.mjs`, `src/analysis/grouping/`, `ui/src/`, evaluation scripts and records under `docs/manual-testing/`.

**Interfaces:** A versioned worker result containing a fixed-length finite embedding and independent crop-quality measures; no result is admitted without Task 2 eligibility. Automation policy records model digest, evaluation set digest, false-association bound, missed-match rate, and effective threshold.

- [ ] Compare local CPU recognition candidates, verify model-weight terms and training-data provenance, then pin exact weights and hashes; do not use a demo threshold as the studio threshold.
- [x] Add a pair-review screen with Same person, Different people and Unsure actions, recording answers separately from production membership and requiring no model names.
- [ ] Sample ordinary and difficult permitted pairs for a representative evaluation set.
- [ ] Use those answers to measure costume, makeup, partial faces, frame edges and multiple people. Define and measure a conservative false-association gate and the resulting manual-review load.
- [ ] Add contained worker contract tests, provisioning verification, and evaluation report. Keep automatic association disabled if the gate is unmeasured or fails.
- [ ] Commit the selected runtime/evaluation slice only after the exact inventory passes.

### Task 4: Anonymous groups and incremental matching

**Files:** `src/storage/migrations.ts`, new focused modules under `src/analysis/grouping/`, `src/analysis/analysisCoordinator.ts`, focused persistence and worker tests.

**Interfaces:** `assessAppearance(eligibleRegion, quality, embedding, policy)` returns `rejected | review | new_provisional_group | join_group`; group membership retains source, model digest, score, policy revision and trusted/provisional state.

- [x] Write failing tests for unique strong match, no match, near-tie, repeat processing, and non-transitive provisional references.
- [x] Add transactional group creation and matching. Only independently trusted references may cause automatic profile association; low-quality and ambiguous results enter review.
- [x] Run focused tests and commit (`86a7cb4`, `586f8fe`; full 525 server tests / 139 UI tests pass).

### Task 5: Corrections and review workspace

**Files:** `src/analysis/grouping/`, `src/http/analysisRoutes.ts`, `shared/analysisDtos.ts`, `ui/src/`, focused UI and API tests.

**Interfaces:** Versioned actions to reject a face, accept/reject a candidate membership, merge/split groups, and assign a studio profile. Reviewed decisions supersede machine proposals.

- [x] Write failing tests for corrections, stale revisions and replay; include reprocessing after correction.
- [x] Add a group review view showing provisional versus reviewed groups, uncertain faces, and separate detection/identity confidence.
- [x] Run focused tests and commit (membership review, merge/split, current group projection and automatic-member corrections).

### Task 6: Lifecycle and rollout

**Files:** `src/analysis/analysisLifecycle.ts`, grouped artifact/index modules, `docs/manual-testing/`, Docker checks.

**Interfaces:** Withdrawal invalidates all eligible embeddings, memberships, indexes and cached counts for the affected permission generation; existing non-grouping image uses remain available.

- [x] Write failing tests for revocation during active work, restart and stale reference cleanup.
- [x] Implement bounded invalidation and verify stop acknowledgement using controlled workers; native runtime acceptance is recorded separately.
- [ ] Test against a consistent copy of the authorized archive, record quality and throughput, then enable automatic decisions only when the measured gate is met. Check Compose project and volume before any live update.
