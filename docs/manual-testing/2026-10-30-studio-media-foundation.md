# Studio media foundation verification — 30 October 2026

Scope: milestone 1 of the [delivery roadmap](../superpowers/plans/2026-10-30-studio-media-roadmap.md), implemented under the [workspace/registry plan](../superpowers/plans/2026-10-30-studio-media-foundation.md). This record covers an operator-only metadata service, not image intake or processing.

## Performed checks

| Check | Actual result |
| --- | --- |
| Existing extension baseline: `npm test` | 370 files / 3,590 tests passed before implementation |
| Studio package: `npm test` from `studio-media-server/` | 5 files / 68 tests passed; real temporary loopback listeners and isolated child processes |
| Studio package: `npm run typecheck`, `npm run lint`, `npm run build` | All exited 0 |
| Existing extension final: `npm test` | 370 files / 3,590 tests passed; studio Node tests were excluded from extension discovery |
| Existing extension final: `npm run typecheck`, `npm run lint`, `npm run build` | All exited 0 |
| Built operator workflow: `node /tmp/studio-media-operator-check.mjs` | All seven checks below passed against `studio-media-server/dist/main.mjs`, using a temporary workspace and generated disposable credentials |
| `git diff --check` | Passed |

The sandbox initially denied loopback listeners; network/process tests were rerun with the required execution approval. The tests did not contact a studio or external image source.

The built operator workflow performed:

1. Registered synthetic photographer/project/submission metadata and received `awaiting_upload`.
2. Replayed the same idempotency key/input and received the same submission.
3. Changed input under that key and received 409.
4. Declared 1,000,000,001 bytes and received 400.
5. Sent the wrong operator token and received 401.
6. Stopped and restarted the built process, preserving both the registration and retry identity.
7. Tried a different studio UUID against the same directory, received startup failure, then reopened the original studio and retrieved its record.

The workflow reported `actualImageBytes: 0`. It removed its temporary workspace after checking. No real participant images, studio credentials, releases, or production database were used.

Automated package tests additionally exercise raw-control/Unicode label limits, exact 1 GB metadata acceptance, unverified digest validation, unknown-field rejection, foreign references, cursor pagination, transaction/migration rollback, catalog-directory refusal, symlink refusal, exclusive process ownership, killed-owner recovery, failed-bind cleanup, bounded/chunked body reads, stalled-body expiry, partial-request shutdown, and absence of credentials/private labels in process output.

## Pending checks and later functionality

- **Pending — outside this milestone:** Chrome/browser interface and real photographer operation.
- **Pending — outside this milestone:** Actual 1 GB transfer, resumability, archive expansion, retained original-image bytes, and quota recovery.
- **Pending — outside this milestone:** Manifest/profile/baseline assignment and participant-purpose/role/withdrawal workflows.
- **Pending — outside this milestone:** Face/person detection, segmentation, background correspondence/style models, and model/resource benchmarks.
- **Pending — outside this milestone:** Mosaic rendering, print color validation, and artwork export.
- **Pending — outside this milestone:** Encrypted hosted deployments, backup/restore operation, and live studio acceptance.
- **Architectural boundary only:** Optional consent-based grouping across a studio's contributed collections; no matching model or implementation was created.

Independent whole-branch review is pending at the time of this record's initial commit. General studio intake remains pending the roadmap's operating acceptance.
