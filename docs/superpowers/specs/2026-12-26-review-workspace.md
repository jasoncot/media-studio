# Review workspace

An operator reviewing a large import should be able to keep the photograph in view while moving through the collection. A filename indicates authorization. Only a prepared preview or thumbnail makes it possible to inspect the image.

## Desktop layout

Use the available viewport below Studio navigation. Give each column its own scroll area. Keep the list filters, viewer navigation and save actions reachable regardless of scroll position. On narrow screens keep each tool accessible with a compact layout and a bounded list.

- Left rail. Show purpose, search and status above the scrolling results. Keep submission, project and photographer filters accessible. Include private thumbnails or placeholders, short status labels and a selected row that scrolls into view. Ellipsize long paths and expose the full name on hover and to assistive technology. Constrain the viewer title too.
- Centre. Fit the upright image on first display. Keep zoom, pan, face overlays, previous and next available. Preserve the coordinate system during zoom and scrolling. Distinguish waiting for analysis, failed preparation, lost access and a failed image load. Zero faces is a valid result.
- Right rail. Preserve crop assignments, manual edits, mask tools, acknowledgements, render status and revision recovery. Keep Save and next available alongside the existing save action. Advance only after a successful save. A failed save retains the current draft.

## Collection and progress

Default to Ready for review, meaning pending with a usable preview or thumbnail. Also offer All images, Awaiting analysis, Reviewed and Needs attention. Include failed and incomplete outcomes under Needs attention. A prepared incomplete result remains available for manual review. Explain an empty queue and offer All images. Search the authorized collection across pages. Changing scope must never reveal another purpose's thumbnails.

Show prepared versus authorized image counts and progress for the current scope. Move authorization and analysis management into Batches. Offer Resume for a single eligible paused batch using existing continuation rules. Direct interrupted or cancelled runs to the applicable recovery controls. Never launch work on selection.

## Acceptance

Use synthetic data with a sparse queue, long unbroken names, multiple pages and both purposes. Confirm that moving through the list leaves the photograph stationary, that the selected row remains visible, and that unsaved work survives errors. Leave the existing Docker deployment and stored jobs untouched.
