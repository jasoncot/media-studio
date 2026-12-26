# US-100: Add a Photo Batch to the Studio from the Browser

> **Status: Implemented. [Live LAN acceptance pending](../manual-testing/2026-12-26-studio-setup-wizard.md).** Design:
> `docs/superpowers/specs/2026-12-17-studio-setup-wizard-design.md`.

**As a** studio operator, **I want** to add a ZIP of photos to the studio media server from my browser
on the LAN and follow it through to review, **so that** I can process a photo backlog without writing API
calls.

#### Description

The review app gains Batches and Status pages. A batch is one ZIP for one photographer and project. The
Batches page shows each batch's stage and next action. The batch page walks through choosing the
photographer and project, uploading with pause and resume, importing, authorizing and starting analysis,
then opens the batch in review. The server accepts requests for host names listed in `.env`, so the page
works from other machines on the LAN.

#### Acceptance criteria

1. With `STUDIO_MEDIA_ALLOWED_HOSTS` and `STUDIO_MEDIA_HOST_ADDR` set, the page loads and works from
   another LAN machine using a listed host name. Requests naming an unlisted host, or sent from another
   website, are refused. With neither set, behaviour is unchanged (localhost only).
2. After login the Batches page lists every batch, newest first, with its photographer, project, stage
   and one next action from the table in the design.
3. A new batch can be created by choosing or creating a photographer and project, then choosing a ZIP up
   to 1,000,000,000 bytes. A larger file is refused before upload, with the limit stated.
4. The upload shows server-confirmed progress, can be paused and resumed, and continues from the
   server's offset after a lost response. After a page reload it continues once the same ZIP is chosen
   again.
5. Retrying any step or clicking twice never creates a second submission, import, authorization or
   analysis job.
6. Import runs with or without a manifest, as chosen. The result shows imported, rejected and ignored
   counts with reasons, and a with-issues result can be acknowledged.
7. "Authorize & analyse" grants the chosen purposes for every image in the batch with the entered
   permission record, starts automatic analysis, and shows progress. That progress is still shown after
   a reload. While the batch's page is open, a job that runs out of time continues automatically for
   its unfinished images, unless the last run finished none. A job is never continued twice.
8. When analysis ends, "Open in review" opens the review page filtered to that batch.
9. The Status page shows intake space, import and each analysis stage in plain words, with a next step
   for each unavailable reason. The top bar shows when something is unavailable.
10. Cancelling an upload asks first. The operator secret is never stored outside page memory or placed
    in a URL.
11. Existing review-page behaviour and its tests are unchanged.

#### Definition of done

- Every criterion is covered by committed tests (server, UI or browser), or listed as a manual check.
- `npm test`, `npm run test:ui`, typecheck (server, UI, browser), lint, build and `npm run test:browser`
  pass from the repository root. The compose contract check passes.
- README covers LAN access, the Batches and Status pages, and the new read endpoints.
- The bananas checkout runs the shipped LAN settings instead of its uncommitted changes.
- A manual-testing record shows a real batch taken from upload to review on bananas from another LAN
  machine.
