# Face group feedback — implementation and validation

Branch: `face-membership-feedback`.

This adds human review of persistent likeness suggestions. Automatic assignments
remain disabled. The existing live deployment has not been rebuilt or migrated.

## Implemented

- **Face groups** opens a paged workspace with protected image previews and face
  boxes. Each suggested match includes the reference face to compare.
- **Same person — join group** records an immutable, versioned human acceptance.
  That face becomes a trusted reference with the original reviewed identity
  anchor retained. A new human confirmation is required for each such promotion.
- **Different people** excludes the rejected group from subsequent suggestions.
- **Undo group match** restores the face's original membership. It does not erase
  earlier negative examples.
- **Group model** selects an existing model by name to label an anonymous group.
  It cannot overwrite a conflicting saved identity. Naming does not merge two
  existing groups; when a model already has a group, likeness review is required.
- Corrections or withdrawal that remove the original anchor invalidate its
  dependent assignment. The current membership revision remains monotonic;
  losing an anchor cannot restore an older accepted match.
- Human feedback changes the authorized reference set used by later suggestions.
  The proposal digest includes the query and gallery, so a changed query label,
  membership, comparison set, or reference identity invalidates an old proposal.
- Revision conflicts and idempotent retries are handled by the API. The UI
  retries the same decision with the same key and requires both previews to load
  before likeness review is enabled.

These group identities are recorded separately from crop-review history. The
existing image collection's model filters still use saved crop assignments;
projecting group-derived identities into those filters remains pending.

## Candidate suggestion workflow

On the same recovered archive copy used for embedding extraction, configure the
normal studio environment and run:

```sh
npm run build
node scripts/suggest-grouping.mjs --archive-copy --candidate /path/to/candidate.json
```

The candidate JSON must provide `modelDigest`, `evaluationDigest`, `threshold`,
`minimumMargin`, `enabled`, `minimumFacePixels`, `minimumSharpness`, and
`minimumDetectorScore`. There are no default production thresholds. Here the
enabled flag controls scoring for an evaluation candidate; it does not authorize
automatic assignments. The command writes suggestions and summary counts only.
Open the copy with the new app build to inspect them under **Face groups**.
The exclusive database owner prevents running this command alongside its server.

## Checks

Automated coverage includes acceptance feedback, rejection suppression,
detachment, identity conflicts, reference removal, preserved revisions, label
changes invalidating proposals, paged API responses without raw embeddings,
preview readiness, named model selection, and retries using the original key.

Verification: 483 server tests and 128 UI tests passed. Server, UI, and browser
typechecks, lint, production build, and 17 Python tests passed. The review found
three correction bugs (revision rollback, a stale query identity, and preview
readiness after refresh); each has a regression test and is fixed.

Pending manual checks:

- Provision the optional evaluation model and extract real permitted examples.
- Generate suggestions using an evaluated candidate and inspect both face boxes.
- Accept, reject, detach, and label a group; restart and verify the decisions.
- Correct or revoke an anchor and verify dependent labels become unavailable.
- Validate matching accuracy on representative pairs and measure abstentions.

Remaining implementation includes validated automation-policy admission,
automatic membership writes, explicit group merge/split, projection into the
image review queues, background backfill/progress, and deployment rollout.
