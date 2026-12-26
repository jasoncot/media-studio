# Studio import progress

On 2026-12-26, Playwright ran the production review UI in headless Chromium at 1024 × 780. The API supplied synthetic batch data throughout.

- Passed. The paused batch showed 5,023 of 32,616 entries checked and the progress bar had the matching value.
- Passed. **Retry import** sent one POST to the existing import's retry endpoint with an empty JSON object and an idempotency key.
- Passed. The refreshed batch showed validation underway with 5,024 entries checked. The validated, skipped and rejected counts added up to 5,024.

![Batch progress after retry](assets/2026-12-26-import-progress.png)

A separate in-memory SQLite check migrated a synthetic schema v12 batch with 100,000 entries to v13. The integrity and foreign key checks passed. The progress query used the import_progress index and returned all 5,023 prior validations.

The progress and timeout update was deployed. The live batch resumed from 5,023 validated files and advanced beyond the old time limit. Interactive Chrome and completion across multiple ZIP reader renewals remain pending.

## Import phase explanations

A second headless Chromium check used the built UI and a synthetic interrupted batch. After one retry, the page displayed **Validating files** with a description of image format, dimensions and decoding. Opening **What do the counts mean?** showed the explanations and an example of a rejected file. Interactive Chrome and live deployment of the updated explanations remain pending.

![Import validation with the counts explained](assets/2026-12-26-import-counts.png)
