# Bulk review discovery — 2026-12-29

Read-only discovery for the proposed bulk/folder review workflow, not acceptance testing of an implemented feature.

- Existing Compose container: healthy, running, same `media-studio_studio-data` volume. No service restart, configuration change or archive mutation was performed.
- Authenticated crop-review and exclusion-review collection endpoints both returned HTTP 200. The studio-wide projection included 38,558 authorized photos, 19,826 prepared, 14,425 ready for crop review and 19,826 ready for exclusion review at the observation time. Capacity reported four configured slots, zero active images and ready availability. Counts are a point-in-time aggregate, not one batch's final report.
- A separate aggregate scan of latest stored machine runs found 19,802 successful analyses: 3,991 without faces, 15,487 with one face and 324 with multiple faces. Of 16,170 stored face proposals, 15,455 scored at least 0.80, 15,338 at least 0.82 and 15,085 at least 0.85. Current permission, saved review basis and prior decisions were not applied by this diagnostic scan; it must not be presented as a bulk-action preview or a precision estimate.
- Code inspection confirms that `automatic_mask` fills face/person boxes into the category mask and expands it. Existing mask overlap cannot be treated as independent face evidence. Existing segmenter output does not retain confidence masks.
- The operator chose current batch/folder scope and an optional reusable preset, rather than automatically applying a policy to later imports.
- The proposed design received a fresh builder check: “nothing important left.”

Pending: design approval, implementation plan, product implementation and automated/manual acceptance of the new bulk/folder features. No bulk face/mask approval, identity assignment, permission expansion or recognition pass was executed during discovery. No new production tests are applicable to these documentation-only changes.
