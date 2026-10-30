# Studio background similarity

**Discussion addendum — 30 October 2026**

Companion to the [studio image intake and mosaic proposal](2026-10-30-studio-image-processing-proposal.md). This addendum proposes comparisons of contributed studio rooms and sets after excluding people. It has not been implemented or benchmarked.

The project owner requested **both** recognition of a matching room/set and comparisons of visual style, displayed separately. The existing requirements of a separate private deployment per studio and a 1 GB maximum ZIP upload continue to apply.

Reference photographs will sometimes be available. The owner clarified that they may be mixed with ordinary images in the same upload and will be explicitly designated as baselines.

## Proposed results

| Result | Meaning | Interpretation limit |
| --- | --- | --- |
| Background correspondence | Visible structures, patterns, and background objects have supporting visual matches | Evidence for review, not proof of the same physical place |
| Scene style similarity | Visible decor, palette, lighting, and scene content have a similar appearance | Different rooms can deliberately have the same style |
| Background coverage and review status | How much usable background remained and whether the exclusions were reviewed | A high score with little usable background should not be presented as a strong result |

Do not collapse the two comparisons into one score. A matching set photographed under different lighting may have weak style similarity; two different sets with similar furnishings may have strong style similarity. Scores are model-dependent rankings, not probabilities that two images depict the same location.

This workflow compares approved images within a studio workspace. It does not determine street addresses, geographical coordinates, who occupied a room, or relationships between profiles. It does not add external image crawling or cross-studio searches. The separate optional [contributed-collection grouping branch](2026-10-30-studio-collection-grouping-boundary.md) does not use room correspondence or style scores to establish person-group membership.

## Mask people before comparison

1. Normalize image orientation and identify all visible people using person segmentation, with face/person detection as additional exclusion signals.
2. Exclude the complete person: hair, face, skin, clothing, and accessories. Expand exclusion boundaries conservatively. Review partial people, reflections, people on screens/posters, and uncertain regions.
3. Allow a reviewer to add exclusions or approve background regions. Overlays, logos, and text should also be excluded where they could dominate matches.
4. Select background-only tiles or regions. Discard any tile intersecting an exclusion and keep a safety margin. Do not send original unmasked pictures to the scene feature extractor.
5. Compare the accepted background regions and report how much evidence was available. Return **insufficient visible background** when coverage or image detail is inadequate.

Face boxes alone leave bodies and clothing in the comparison. Blurring people can also preserve appearance cues. Conversely, comparing pictures with identical black cutouts can reward the artificial shapes instead of the room. The proposed background-only regions avoid treating masked pixels or person silhouettes as comparison evidence.

Do not generate replacement scenery through inpainting: invented pixels would be evidence for an invented scene. Do not extract features from the original picture and merely hide people in the preview afterward. Segmentation can miss a person or reflection, so automatic exclusion is not a guarantee; uncertain images need review before indexing.

MediaPipe offers person/background segmentation and a multiclass model covering hair, skin, clothes, and accessories. Its selfie-oriented models must be evaluated on this collection rather than assumed to cover every full-body or group image. [MediaPipe segmentation models](https://developers.google.com/edge/mediapipe/solutions/vision/image_segmenter)

## Approaches considered

| Approach | Strength | Limitation |
| --- | --- | --- |
| Palette and texture measurements | Simple baseline, explainable, inexpensive to process | Similar colors do not establish a matching set; lighting can change the measurements |
| Learned visual descriptors on background-only regions | Broader visual retrieval and style comparisons | Rankings need validation; results depend on crop selection, resolution, and training data |
| Candidate retrieval followed by background geometry checks | Adds evidence from corresponding visible details | Repeated furniture and wall patterns can still mislead; viewpoint and occlusion can hide real matches |

**Recommendation:** benchmark the hybrid approach. Use descriptors to retrieve candidates, then add geometry evidence for the background-correspondence result. Keep style comparison independent. Retain a simple palette baseline to show whether the learned models actually improve the task.

## Model and software candidates

The proposed uses below are engineering hypotheses to evaluate, not claims that these models are certified location detectors.

| Stage | Candidate | Proposed use |
| --- | --- | --- |
| Person exclusion | MediaPipe segmentation, compared with DeepLabV3 using a MobileNetV3 backbone | Benchmark person-mask coverage, especially partial people, clothing, and multiple-person scenes. [MediaPipe](https://developers.google.com/edge/mediapipe/solutions/vision/image_segmenter), [Torchvision model](https://docs.pytorch.org/vision/stable/models/generated/torchvision.models.segmentation.deeplabv3_mobilenet_v3_large.html) |
| Background candidate retrieval | DINOv2 ViT-S/14 as an initial compact baseline | Evaluate visual descriptors extracted only from approved background regions. The upstream small backbone has 21 million parameters; this alone does not specify runtime memory. Newer DINOv3 is also available, but is not assumed necessary for the pilot. [DINOv2 model documentation](https://github.com/facebookresearch/dinov2) |
| Style comparison | A compact pretrained OpenCLIP model plus palette/lighting measurements | Evaluate similarity of scene content and decor; this is a proposed application of its image representations, not a built-in same-room verdict. [OpenCLIP](https://github.com/mlfoundations/open_clip) |
| Correspondence verification | OpenCV local feature matching and robust geometric estimation | Match background details between candidates. A planar transformation supports a matched surface, not proof that an entire three-dimensional room is identical. [OpenCV feature matching](https://docs.opencv.org/4.x/d1/de0/tutorial_py_feature_homography.html) |

Pin each library version, model artifact, preprocessing configuration, and license before the pilot. Model-weight terms must be reviewed separately from library licensing. Do not enable upgrades merely because a newer checkpoint exists.

## Processing hooks and records

Face/person detection and segmentation run after orientation normalization and before background selection, as described in the [overall plan's detection-module placement](2026-10-30-studio-image-processing-proposal.md#placement-of-detection-modules). These replaceable modules supply exclusion regions and masks, not identity comparisons.

Add the following capabilities to the proposed media pipeline, with the inputs and outputs kept separate from face crops and profile assignments:

- **Person exclusion:** produce a versioned exclusion mask, uncertainty flags, and reviewer edits.
- **Background selection:** produce accepted region coordinates, source references, and coverage measurements.
- **Scene descriptors:** produce background-region descriptors with the model and preprocessing version recorded.
- **Candidate retrieval:** return image candidates from the same authorized studio collection.
- **Correspondence verification:** produce matched-background evidence and a separate correspondence score.
- **Style comparison:** produce a style ranking independently of correspondence verification.
- **Review:** allow staff to confirm a studio-supplied room/set label or mark the comparison inconclusive.

The scene comparison inputs must omit profile names, filenames containing participant names, GPS/EXIF data, and unrelated catalog metadata. Scene descriptors are derived assets with the same access and deletion lifecycle as their source. A source withdrawal must remove affected index entries and cached comparisons as well as visible previews.

## Optional baselines in mixed uploads

Accept explicitly designated baseline images alongside ordinary images in the same ZIP. Do not require a separate archive or a special folder, and do not infer baseline status merely because an image appears to contain no people.

The proposed designation methods are an `asset_role=scene_baseline` manifest entry or explicit selection during import review. An optional `scene_ref` associates several reference photographs with a studio-declared set; different angles and lighting conditions can share that reference. A baseline without a set label remains a reference image without inventing a named location. The [main proposal's manifest example](2026-10-30-studio-image-processing-proposal.md#upload-and-profile-assignment) includes both kinds of image in one submission.

Baseline status is a declaration of intended use, not a guarantee that a photograph is people-free. Apply the same person exclusions, uncertainty review, and background-coverage checks to baselines. Keep the reference designation and its provenance separate from image-byte deduplication and profile assignment.

With baselines, return comparisons to the designated reference images alongside the two separate scene scores. Without baselines, allow image-to-image comparisons and candidate retrieval, but do not turn a visual grouping into a confirmed room label. Room names remain studio declarations rather than inferred real-world addresses.

Version reference membership so adding, replacing, or withdrawing a baseline invalidates affected cached comparisons. A baseline's use in comparison does not automatically approve it for mosaic tiles or public artwork.

## Capacity implications

Use the existing **8 vCPU / 16 GiB RAM** regular-studio estimate as a starting CPU pilot, with bounded jobs and a separate scene-descriptor worker. Trial a 4–6 GiB descriptor-process budget and avoid running all processing stages simultaneously at full concurrency. These are proposed allocations, not measured requirements or throughput promises.

This stage adds segmentation, potentially several descriptor evaluations per source image, index storage, and cached comparison results. The earlier face-detector throughput assumptions cannot be reused. Measure the complete pipeline and index size on the pilot collection before quoting capacity.

A GPU may become useful for neural feature extraction at larger volumes, but a purchase is not justified by model names alone. Measure CPU latency, queue completion time, peak RAM, and any GPU benefit using the selected model, image resolution, tile count, and batch size. Similarity queries over precomputed descriptors have different resource needs from initial image processing.

## Pilot acceptance

Use authorized examples with studio-confirmed set labels, plus visually similar but distinct sets. Include different angles, mirrored images, day/night lighting, changed decor, repeated furniture, compression, multiple people, and reflections.

Check that:

- Changing the people while retaining the background does not materially drive the rankings; independently review masks rather than relying only on score stability.
- Changing the background while retaining similar foreground composition changes the result appropriately.
- Excluded silhouettes, logos, text, and blank regions do not dominate matches.
- Distinct sets with similar style can rank highly for style without being reported as confirmed matching locations.
- Little visible background or uncertain masking produces abstention/review rather than a confident match.
- Reviewers can see the background regions that contributed evidence and understand the two separate scores.
- A mixed ZIP retains explicit baseline roles and ordinary image roles, with no automatic promotion of an apparently empty photograph.
- Comparisons work without a supplied baseline; a baseline containing a person still receives exclusions and review; changing reference membership invalidates affected cached comparisons.
- Access restrictions and source deletion apply to descriptors, indexes, caches, and displayed results.

Set thresholds only after testing on these examples. No universal percentage cutoff or same-location probability is proposed.

## Next design decisions

Optional, explicitly designated baselines in mixed uploads are an established requirement. Confirm how often camera angles change and whether the intended volume is occasional pair comparisons or searchable collections. These remaining choices determine the pilot dataset, indexing requirements, and which matching approach is worth operating.
