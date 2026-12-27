# Existing record selectors

Implemented searchable existing-record choices for review filters, submission authorization, pair-review submission scope, batch setup projects and photographers, and model selection in crop details. Review filter lists are independent of the currently displayed images. Paged lookups continue through the final page; failures show a retry action. Existing selections are preserved while searching or loading.

Automated verification: all 125 UI tests pass, including later-page submission selection and recovery after a failed lookup. UI and browser TypeScript checks, lint, and the production build pass.

Manual checks pending on an isolated build:

- Use a studio with more than one API page of batches, projects and photographers. Select an older batch while the Ready image list is empty.
- Search by names, choose duplicate names using their displayed identifiers, and confirm keyboard access and layout at narrow widths.
- Temporarily interrupt a record lookup and use Retry to recover.
- Change pair-review submission scope and confirm permission evidence is cleared before authorizing another batch.
- Assign an existing model from crop details, save, and reopen the crop.

The running Docker deployment was not updated as part of this change.
