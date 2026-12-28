# Measured policy and automatic assignment

This continues the face-group feedback implementation on
`face-membership-feedback`. It adds automatic membership writes for already
extracted faces, with no active policy by default. No live policy was created or
enabled and the deployment has not been changed.

## Evaluation and approval

The stored-embedding evaluator takes a candidate configuration, disjoint gallery
and holdout appearance IDs, human identity labels, example categories, and explicit
acceptance limits. It recomputes the matching results from current authorized
embeddings. It rejects duplicate appearances and gallery/holdout overlap.

The limits specify confidence, minimum matched/known/novel example counts,
required categories and category counts, and maximum wrong-association,
missed-match and manual-review rates. The gates use one-sided exact binomial
upper confidence limits. Zero observed errors never means a zero upper error
bound. No production similarity threshold or acceptance limits are supplied as
defaults. Permissive thresholds used by synthetic tests are not studio settings.

Data representativeness, independence of source frames, near-duplicates, and
model-weight/training provenance still require actual assessment. Statistical
calculations cannot establish these properties. An explicit operator approval
with evidence is required after the numerical gates pass.

On a recovered archive copy, record a validation manifest with:

```sh
npm run build
node scripts/evaluate-grouping.mjs --archive-copy --manifest /path/to/validation.json
```

The manifest contains `candidate` (model/quality/threshold configuration),
`cases` (`embeddingId`, human `expectedGroupId` or null for a novel identity,
`stratum`), `referenceIds`, and `limits`. This is an internal validation manifest,
not an operator UI that asks users to paste IDs. Automatically constructing this
holdout from the existing pair-review answers remains pending; a single
different-person pair cannot establish that a face is novel to an entire gallery.

Open **Face groups → Automatic matching settings** on that copy to review
measured policies. A policy can be enabled only when it passed, its original
inputs remain current, and the operator supplies validation evidence and confirms
the sample represents the archive. Failed or stale policies cannot be enabled.
Policies can be disabled from the same screen.

## Automatic application and corrections

**Apply automatic matches to extracted faces** runs bounded batches through the
remaining extracted faces, advancing a cursor and reporting progress without
requiring a new click for every batch. It can be stopped and run again; repeated
application preserves existing state.

Only a unique high-quality match to an independently reviewed reference can
receive automatic group/identity membership. New or uncertain faces retain
anonymous groups and review status. Automatic matches remain provisional and
never become trusted references through automatic application. Human accept,
reject, or detach actions remain authoritative and suppress automatic overwrite.

An automatic membership retains its policy, original anchor, exact reference,
proposal, score and matching context. Changed inputs, a changed competing
reference set, disabled policy, removed reference, or manual correction prevents
stale automatic identity projection. The stored crop-review history is preserved.
Automatic matches retain their Same person, Different people, and Undo controls.

## Verification and pending work

- 489 server tests and 131 UI tests passed, including API approval/application,
  inactive defaults, failed/stale evaluation gates, provisional references,
  manual corrections, cursor progression, and a newly ambiguous gallery.
- Server/UI/browser typechecks, lint and production build checked separately.
- Model inference, real archive quality/throughput, representativeness, actual
  approval and automatic assignment on an archive copy remain pending.

Group merge/split, image-queue projection of group-derived identities, online
embedding backfill, and original detection-job continuation across runtime
versions are still separate implementation tasks. The offline extraction path
continues to use the optional evaluation-only recognition worker.
