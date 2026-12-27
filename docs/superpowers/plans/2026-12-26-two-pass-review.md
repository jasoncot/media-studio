# Two-pass review implementation plan

See [the approved design](../specs/2026-12-26-two-pass-review-design.md).

1. Add purpose-scoped confirmed and unassigned collection queries and count matches before pagination. Verify filtering against current revisions.
2. Wire the two passes into Review. Confirm or dismiss faces in the editor, save empty reviews, keep failed saves in place, and advance across pages after success.
3. Reuse rendered crops and registered model references for assignment. Preserve crop geometry, existing labels and the exclusion workflow.
4. Verify both passes from the Review entry point, including the last photo, reopening and retrying a save, then run repository checks.
