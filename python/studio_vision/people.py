import zipfile
from studio_vision.result_validation import model_asset, region

def validate_detections(detections, width, height):
    if len(detections) > 25:
        raise ValueError("invalid_vision_result")
    regions = []
    for detection in detections:
        value = region(detection["box"], detection["score"], width, height)
        if detection["index"] == 0:
            if detection["label"] != "person":
                raise ValueError("person_metadata_mismatch")
            if value is not None:
                regions.append(value)
    return {"regions": regions, "reasonCodes": ["native_person_limit"] if len(detections) == 25 else []}

def detect(rgb, settings):
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import ObjectDetector, ObjectDetectorOptions, RunningMode
    path = model_asset(settings)
    with zipfile.ZipFile(path) as archive:
        labels = archive.read("labels.txt").decode("utf8").splitlines()
    if len(labels) != 90 or labels[0] != "person":
        raise ValueError("person_metadata_mismatch")
    options = ObjectDetectorOptions(base_options=BaseOptions(model_asset_path=path, delegate=BaseOptions.Delegate.CPU), running_mode=RunningMode.IMAGE, score_threshold=0.25, max_results=-1)
    with ObjectDetector.create_from_options(options) as detector:
        result = detector.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
        detections = []
        for detection in result.detections:
            if len(detection.categories) != 1:
                raise ValueError("invalid_vision_result")
            category, box = detection.categories[0], detection.bounding_box
            detections.append({"index": category.index, "label": category.category_name, "score": float(category.score), "box": {"x": box.origin_x, "y": box.origin_y, "width": box.width, "height": box.height}})
        return validate_detections(detections, rgb.shape[1], rgb.shape[0])
