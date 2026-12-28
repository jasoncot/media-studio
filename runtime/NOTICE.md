# Studio analysis runtime notices

SFace is an optional evaluation candidate, pinned to the exact OpenCV Zoo
`face_recognition_sface_2021dec.onnx` artifact. The publisher's model directory
states Apache-2.0. The exact training-data provenance remains unresolved (see
<https://github.com/opencv/opencv_zoo/issues/313>); this is not a completed
production model assessment. Provisioning includes it only with
`--recognition-evaluation` and retains the publisher's license. Normal builds
and older runtime inventories remain valid without it. To evaluate it, provision
a separate new runtime directory; published runtime directories are immutable.
Recognition requests require an evaluation job and a current authorized face
basis. A model's presence does not enable automatic identity association.

CPython 3.12.16 uses the PSF license. YuNet's pinned OpenCV Zoo model directory uses MIT. MediaPipe and OpenCV use Apache-2.0 and include component notices; NumPy uses BSD-3-Clause with bundled notices. Installed distributions' license files are retained in their dist-info directories and hashed in the runtime inventory. Native library inventory records the actual host dependencies separately.

MediaPipe BlazeFace full-range and SelfieMulticlass model cards specify Apache-2.0. The TensorFlow EfficientDet-Lite0 int8 publisher listing identifies instance 993/version 1 as Apache 2.0. Its download is not asserted byte-identical to Google's metadata-bearing model. Provisioning retains the listing, cards and YuNet license and hashes their bytes. Framework terms and model terms are separate records.

The committed model lock pins the exact source artifacts. Processing never downloads models, loads contributed weights or treats an installed framework license as evidence of all model terms. BlazeFace is an evaluation comparator; YuNet is the operational face candidate. Published inference timings and a positive fixture do not establish studio recall or throughput.

The pinned MediaPipe shared library links GLESv2/EGL dispatch libraries even for the explicitly selected CPU delegate. `vision-native.lock.json` pins the two Ubuntu26.04 packages required when absent on the host; their copyright notices are retained and hashed in the private prefix. This does not enable a GPU delegate, install a graphics driver or expose GPU devices. Fresh private provisioning includes these packages. To extend an already verified private runtime, run `npm run build`, `npm run runtime:analysis:native`, then `npm run runtime:analysis:stage` during an operator maintenance window. Existing native files remain immutable; the extension is versioned and changes the inventory/result fingerprint.
