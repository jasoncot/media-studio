# Studio detection pilot: implementation and measured resource addendum

This updates the [studio proposal](2026-10-30-studio-image-processing-proposal.md) with implementation evidence. The contributed-image pipeline now has detection, manual crop/profile review, person-exclusion masks, purpose grants and revocation. Final browser/process acceptance and representative studio quality assessment remain pending. Artwork and automatic person grouping remain separate milestones.

## Models and processing

| Component | Pinned implementation | Function and limits |
| --- | --- | --- |
| Face proposals | YuNet, OpenCV 4.12.0 | Geometry and scores; threshold 0.6, NMS 0.3, top-K 5,000, retained output cap 256 |
| Evaluation comparator | MediaPipe BlazeFace full range, MediaPipe 0.10.35 | Evaluation-only face geometry; threshold 0.5, NMS 0.3, output cap 256; its lower native cap has not been independently characterized |
| Person proposals | EfficientDet-Lite0 int8, MediaPipe 0.10.35 | Retains person geometry; reaching 25 unfiltered native detections marks the result incomplete |
| Foreground mask | SelfieMulticlass 256×256 | Categories 1–5 plus face/person boxes, with one conservative dilation; manual restoration follows automatic exclusion |
| Preparation and rendering | Sharp 0.35.5 / libvips | Upright, metadata-free RGB/preview output; crop previews at most 512 pixels, without upscaling |
| Review page | React 18.3.1 / Vite 8.3.5 | Private correction tools, explicit profile assignments, independent crop/exclusion revisions and render status |

Exact model URLs, sizes, hashes and license markers are in [models.lock.json](../../studio-media-server/runtime/models.lock.json). Python, wheels, native libraries and worker programs are inventoried separately. A changed runtime fingerprint cannot silently replace an interrupted job's recorded version. Models are staged explicitly; processing workers have no network or GPU access.

Face proposal counts are not counts of unique individuals. Profile tags are explicit reviewer decisions; source-level profile declarations do not automatically label detected faces. This milestone adds no identity matching or embeddings.

## Technical measurements

The measured split contains one licensed 512×512 NASA technical fixture and one synthetic 256×128 empty image. Both were imported and authorized through real operator APIs. Both detectors used the same normalized RGB per image. The canonical result digest (`resultSha256`, compact JSON before adding that field) is `09c3244f8a557bff27c82c3a2ca509cfe423bcd3de725d8ee0414c0d6d70e6a3`; its runtime fingerprint is `db386bdbc8f845cf2746d647478c43b98f5145482ed365c7f96fdb1031e1b492`.

The following measurements are from the NASA fixture. Times include worker startup/stop. Memory is MiB (1,048,576 bytes).

| Stage | Wall time | Kernel cgroup peak | Sampled process-tree RSS peak |
| --- | ---: | ---: | ---: |
| Preparation | 618 ms | 41.6 MiB | 91.2 MiB |
| YuNet + person + segmentation | 1,643 ms | 143.9 MiB | 249.5 MiB |
| BlazeFace comparator | 949 ms | 70.7 MiB | 155.9 MiB |
| Mask rasterization | 187 ms | 19.7 MiB | 73.4 MiB |
| One default crop render | 214 ms | 23.5 MiB | 73.2 MiB |

Within the combined Python worker, measured model calls took about 34 ms for YuNet, 676 ms for person detection and 371 ms for segmentation. The BlazeFace call took about 607 ms including its task initialization. These values describe this isolated cold-worker design and this host.

End-to-end image times were about 3.65 seconds and 2.65 seconds. Verification/probe setup took about 15.05 seconds separately. Staged bytes were 1,434,822 and 131,264; all evaluation derivatives and reservations were removed afterward. Original hashes remained unchanged, and the fixture contribution was withdrawn through the API.

RSS is sampled every 20 ms and can count shared pages in several processes; it is not interchangeable with kernel cgroup accounting. Kernel `memory.peak` is captured after the terminal result and before worker release. The private JSON report includes hashes, model thresholds, component times, queue/disk measurements and missing-annotation indicators.

Both detectors proposed one face in the NASA image. No face/person boxes or mask truth were supplied for it, so precision and recall are **unmeasured**. The synthetic empty image had zero proposed faces/people and zero excess or missed mask pixels. Empty-denominator precision, recall and IoU are reported as null. These two inputs do not establish studio accuracy, costume/makeup performance, unique-person counts or 1 GB batch throughput. The studio quality status remains pending.

## Initial private deployment sizing

A provisional pilot allocation is **4 vCPU, 8 GiB RAM and a 128 GiB data volume**, with OS/runtime space budgeted separately. This follows configured concurrency and quotas; it is not a measured throughput guarantee.

- Import and analysis each have one active worker lane and four queued jobs. Each contained worker has a 2 GiB memory limit, zero swap, one CPU equivalent, 32 tasks and 64 MiB private temporary space. Two lanes can run concurrently.
- Default quotas total 110 GiB: 10 GiB intake, 80 GiB originals and 20 GiB derivatives. Admission also retains 1 GiB filesystem headroom and accounts for outstanding reservations.
- Each ZIP is at most 1,000,000,000 bytes, at most 8 GiB expanded and at most 10,000 entries. Static originals are at most 64 MiB and 64 million pixels. Automatic image work shares a 120-second budget across retries; a batch has a one-hour execution budget.

The tested native packaging uses Linux x86-64, systemd/cgroup v2 and bubblewrap. The private build/native package locks target Ubuntu 26.04. Provisioning, OS upgrades and runtime verification belong in a controlled maintenance procedure; unsupported processing reports an unavailable reason.

## Studio pilot gate

Use representative authorized annotations across pose, size, occlusion, costumes/makeup, groups and image quality. Record missed regions, excess masking, crop acceptance/corrections, latency and storage before setting studio-specific targets. The evaluation tool accepts only non-identity annotations and exact current purpose generations. It runs offline with the studio's single database-writer lock and refuses workspaces that require recovery first.

Reviewers must inspect the full image before marking an exclusion review complete. A consumer can use a reviewed mask only after that acknowledgement and the matching server render are current. Revocation denies access immediately, stops affected workers/streams and cleans only the ended purpose generation; independent contributions and purposes remain separate.

The exact licensed/synthetic [technical measurement report](../manual-testing/data/studio-detection-technical-evaluation.json) is retained with the acceptance evidence for studio review.
