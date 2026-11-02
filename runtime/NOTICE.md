# Studio analysis runtime notices

CPython 3.12.16 uses the PSF license. YuNet's pinned OpenCV Zoo model directory uses MIT. MediaPipe and OpenCV use Apache-2.0 and include component notices; NumPy uses BSD-3-Clause with bundled notices. Installed distributions' license files are retained in their dist-info directories and hashed in the runtime inventory. Native library inventory records the actual host dependencies separately.

MediaPipe BlazeFace full-range and SelfieMulticlass model cards specify Apache-2.0. The TensorFlow EfficientDet-Lite0 int8 publisher listing identifies instance 993/version 1 as Apache 2.0. Its download is not asserted byte-identical to Google's metadata-bearing model. Provisioning retains the listing, cards and YuNet license and hashes their bytes. Framework terms and model terms are separate records.

The committed model lock pins the exact source artifacts. Processing never downloads models, loads contributed weights or treats an installed framework license as evidence of all model terms. BlazeFace is an evaluation comparator; YuNet is the operational face candidate. Published inference timings and a positive fixture do not establish studio recall or throughput.
