# Review Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the viewer stationary while finding, reviewing and saving photographs in a partially prepared archive.

**Architecture:** Filter and count eligible entries in SQLite before pagination. Keep navigation in React, reuse private media loading and share recovery logic with Batches.

**Tech Stack:** Node 24.18.0, SQLite, TypeScript, React, Vitest, Playwright.

**Spec:** [Review workspace](../specs/2026-12-26-review-workspace.md)

## Global Constraints

Run npm ci at the repository root under Node 24.18.0. Use temporary fixtures only. Leave the existing Docker deployment and stored jobs untouched. Preserve credential handling, purpose boundaries and expected revisions.

## Review Focus

1. Only a later page contains prepared photographs.
2. Changing purpose while a thumbnail loads must clear private content.
3. An unbroken filename must never widen the grid.
4. Failed or partially acknowledged saves must retain edits and selection.
5. An interrupted job must never trigger an automatic continuation from Review.

### Task 1: Authorized collection queries

**Files:** shared/analysisDtos.ts, src/http/analysisRoutes.ts, src/analysis/analysisReports.ts, src/analysis/__tests__/analysisReports.test.ts

**Interfaces:** Extend EntryFilter with optional queue ('ready' | 'all' | 'awaiting' | 'reviewed' | 'attention') and search (string). Extend EntryPage with optional progress ({ prepared: number, total: number }). Include an optional attention flag on EntryListItem. Keep existing callers unchanged when queue is omitted.

- [ ] Add sparseQueue tests with 101 awaiting entries followed by one prepared match. Assert `expect(page.progress).toEqual({prepared:1,total:102})` and `expect(page.items).toHaveLength(1)`. Cover expired grants, literal search, incomplete and failed outcomes and reviewed exclusions.
- [ ] Run npm test -- analysisReports and confirm missing queue support fails.
- [ ] Validate query values and use bound SQL parameters. Match active grants and generation, latest applicable outcomes and saved review basis before limiting results. Count the authorized scope independently of queue and search. Avoid building full reports for skipped rows.
- [ ] Rerun the focused suite and check stable cursors and counts with both purposes.
- [ ] Commit the collection API and tests together.

### Task 2: Independent scrolling and selection

**Files:** ui/src/App.tsx, ui/src/CollectionList.tsx, ui/src/ImageWorkspace.tsx, ui/src/review.css, ui/src/__tests__/App.test.tsx, test/browser/review.spec.ts

**Interfaces:** Consume EntryPage via ReviewApi.entries. Pass optional onPrevious and onNext callbacks of type () => void to ImageWorkspace. Missing callbacks disable the corresponding action.

- [ ] Add tests for default ready filtering, empty results, purpose switching during a thumbnail fetch and navigation across pages. In Playwright scroll past a 300-character name and assert `expect(await viewer.boundingBox()).toEqual(before)` and `expect(await rail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)`.
- [ ] Run npm run test:ui -- App.test and npm run test:browser -- review.spec.ts to demonstrate missing controls and overflow.
- [ ] Keep query, cursor and selected entry coherent on refresh. Cancel stale reads. Load visible thumbnails with usePrivateMedia. Provide the five filters, search, full name tooltip, loading and empty states.
- [ ] Constrain the layout below the top bar with shrinkable grid tracks and independent overflow. Keep controls outside scrolling lists. Scroll selected rows into view and bound the list on narrow screens.
- [ ] Rerun both suites and verify keyboard navigation and long paths. Commit the layout and list changes.

### Task 3: Viewer and save workflow

**Files:** ui/src/ImageWorkspace.tsx, ui/src/CropEditor.tsx, ui/src/ExclusionEditor.tsx, ui/src/App.tsx, ui/src/review.css, ui/src/__tests__/ImageWorkspace.test.tsx, test/browser/review.spec.ts

**Interfaces:** Add optional onSavedNext?: () => void to both editors. Reuse the existing save functions and invoke the callback only after all writes succeed.

- [ ] Test missing media, denied access and decode failure. Simulate a failed second crop chunk and assert `expect(onSavedNext).not.toHaveBeenCalled()`. Retry and assert `expect(onSavedNext).toHaveBeenCalledTimes(1)`. Exercise mask acknowledgement and the last row.
- [ ] Run npm run test:ui -- ImageWorkspace and verify the new cases fail.
- [ ] Add fit, zoom and scroll panning with the overlay aligned to the rendered image. Report distinct unavailable states. Keep save actions pinned and preserve retry keys. Refresh the queue after saving without skipping the next eligible row.
- [ ] Rerun UI and review browser tests including zoomed crop dragging and unsaved navigation. Commit the viewer workflow.

### Task 4: Batch management and progress

**Files:** ui/src/App.tsx, ui/src/RunPanel.tsx, ui/src/batches/BatchPage.tsx, ui/src/batches/AnalyseStep.tsx, ui/src/__tests__/App.test.tsx, ui/src/__tests__/BatchPage.test.tsx, test/browser/wizard.spec.ts, docs/manual-testing/2026-12-26-review-workspace.md

**Interfaces:** Use EntryPage.progress and existing stageOf and StudioApi.continueJob. Keep grant and single-image actions reachable in Batches with explicit submission and image scope.

- [ ] Test paused, interrupted, cancelled and mixed collections. Assert `expect(api.continueJob).not.toHaveBeenCalled()` on open and one call after eligible Resume. Verify counts and retained access to grant and job controls.
- [ ] Run npm run test:ui -- App.test BatchPage and verify missing progress and recovery paths fail.
- [ ] Move management controls and job polling to Batches. Show scoped progress and refresh during active processing. Reuse continuation keys and handle an already continued job by reloading. Link other states to appropriate batch controls.
- [ ] Run all AGENTS.md checks and the isolated browser suite. Record manual checks including narrow layouts and mark unperformed checks pending.
- [ ] Commit batch integration and verification records.
