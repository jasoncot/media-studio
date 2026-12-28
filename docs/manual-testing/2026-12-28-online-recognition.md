# Online recognition and group feedback — 28 December 2026

The implementation adds a persistent, opt-in archive recognition planner. In
Face groups, open **Archive recognition**, then **Process analyzed images**.
The server checks authorized, already analyzed images in bounded shards. Images
without faces skip recognition; completed embeddings and recorded abstentions
are not repeated. New analysis and crop corrections schedule another pass while
the planner remains enabled. Closing the browser does not stop it. **Stop
recognition pass** waits for contained work to stop.

The optional candidate runtime is included in a separate Docker build with
`STUDIO_MEDIA_RECOGNITION_EVALUATION=1 docker compose build`. The default is `0`;
ordinary builds preserve the existing required asset inventory. This candidate
uses the pinned SFace weights documented in `runtime/NOTICE.md`; unresolved
training-data provenance remains a release consideration. A new inventory has
a different fingerprint. Keep the existing runtime/deployment available until
interrupted detection work has been handled. Recognition extraction and
automatic matching are separate: extraction requires grouping permission;
automatic matching additionally requires a measured, explicitly approved policy.

Automatic matching jobs persist progress and continue on the server. Group
labels and membership corrections enqueue bounded matching passes. Current
group identities appear in image reports, model filters and assignment queues.
They do not overwrite saved crop review snapshots. Automatic results remain
provisional until reviewed. Fully matched images leave face confirmation.

Under an approved policy, a qualifying unmatched face can seed a provisional
anonymous group. New faces must match that original seed directly. Automatic
members never become additional reference targets. A later competing seed can
make an earlier match ambiguous, so new seeds schedule another matching pass.
Naming a seed requires viewing that reference, or explicitly confirming its
likeness first; an automatic member cannot silently name an unseen reference.
Splits preserve separation constraints during subsequent matching passes.

In **Automatic matching settings**, a validation dataset JSON file can be
recorded directly in the app. It uses the same `candidate`, `cases`,
`referenceIds` and `limits` manifest as `scripts/evaluate-grouping.mjs`.
The API recomputes the report from current authorized stored embeddings,
rejects stale references, and replays the same request without creating another
policy. A dataset import never enables matching. Approval still requires
passing measured gates and explicit operator evidence. The import is bounded
to 2 MiB; other operator request bodies retain the existing 16 KiB limit.
Interactive evaluation is bounded to 25,000 query/reference comparisons and
32 required strata. Limits accept only the documented schema. Selecting or
importing another dataset clears the previous approval evidence and attestation;
an already enabled policy stays enabled until explicitly disabled or replaced.

The **Continue remaining with current build** action is an explicit migration
for interrupted detection jobs whose runtime differs. It creates a child job
containing unfinished work; completed images and saved reviews remain intact.
It does not resume recognition or select a matching threshold.

Automated checks use synthetic images and controlled worker boundaries. They
cover separate recognition budgets, no-face skipping, repeat extraction,
permission invalidation during active extraction, cancellation/rescan,
expiry-aware counts, group projection, matching job persistence and controls.
Selected-face permission is bound to the target rectangle; moving that target
requires fresh eligibility. An edit to another crop preserves an unchanged
appearance and its explicit membership correction.

Completed native checks:

- Built the optional runtime in the separate local image
  `studio-media:recognition-evaluation` (`29534dffdeb4…`) from `586f8fe`.
  Provisioning, staged-worker verification and all model asset hashes passed.
- Ran `scripts/check-recognition.mjs` inside a disposable systemd container with
  the real contained workers and synthetic media. A deliberately false detector
  proposal yielded one redetection abstention, zero embeddings; another pass
  skipped it. All workers stopped, the saved prepared image stayed intact,
  and grouping revocation removed the abstention. The test container was removed.
- Loaded pinned SFace and computed 128 finite, nonzero features from a constant
  synthetic 112×112 input. The standalone smoke needed the same one-thread
  OpenBLAS/OpenCV settings already enforced by the worker launcher. This checks
  model loading and tensor execution, not face alignment or recognition accuracy.

Pending manual checks:

- Verify the positive face-redetection, alignment and embedding path, memory
  and throughput on an authorized, representative copied archive.
- Run against a consistent copy of the authorized archive. Record throughput,
  restart behavior, preview rendering and original-review preservation.
- Complete representative same/different-person labels and quality cases.
  Evaluate measured settings; no production threshold or real policy is enabled.
- Verify the original detection continuation against the copied archive before
  selecting it on the live deployment.
- Validate provisional anonymous grouping on the copied archive, including a
  mistaken early seed, near-ties, a split followed by another matching pass,
  naming a reference, and revocation of unrelated policy evaluation evidence.

No live deployment was rebuilt, restarted or reprocessed for these checks.
