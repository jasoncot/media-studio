# Explicit group corrections

**Face groups → Group corrections** now provides existing group selection for
merge and a per-face split action. The API supports splitting up to 100 selected
faces together. Inputs are resolved from current authorized appearances.

Merges require both group versions. Conflicting known identities are refused;
their original identity decisions must be corrected first. Both sets of existing
human-confirmed members become independent reviewed seeds in the destination.
Historical accept/reject records remain immutable, and a group redirect preserves
their meaning after a merge. Rejected groups resolve through the same redirects.

Splitting creates an anonymous group for the selected faces, superseding their
inherited membership without overwriting crop labels. An unselected reviewed
remainder stays together even if its original anonymous anchor was selected for
the split. A face with a directly saved crop identity cannot silently lose that
identity through a split. Group and selected membership versions protect against
stale corrections, and retried keys replay the recorded correction.

Group versions also advance after human accept/reject/detach decisions. Evaluation
input snapshots exclude the group's UI version alone, so an unrelated membership
change does not invalidate unchanged validation appearances. Actual appearance,
identity, permission, embedding, or individual review changes still invalidate
their evaluation evidence.

The group picker loads all pages and shows model names or anonymous group numbers.
Refreshing correction choices also refreshes the source face's current revision.
No UUID copy/paste is needed in this UI.

Automated tests cover API and UI selection, merge replay, known-identity conflicts,
membership conflicts, anchor splitting, remaining-group continuity, symmetric
merge confirmation, and retained historical records. Full suites: 495 server
tests and 133 UI tests passed before the final focused correction run; the latest
focused grouping tests also passed. Manual archive checks remain pending:

- Merge an anonymous group into an existing model's group; verify its model name.
- Split a mistaken likeness and verify the other members remain together.
- Refresh an older tab after a correction; verify stale requests are refused.
- Revoke a selected appearance and verify it is unavailable to later corrections.

This has not been deployed to the live archive. Group identities in image review
queues and online embedding backfill remain separate work.
