from studio_vision.result_validation import model_asset, region

def detect(rgb, settings):
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import FaceDetector, FaceDetectorOptions, RunningMode
    options = FaceDetectorOptions(base_options=BaseOptions(model_asset_path=model_asset(settings), delegate=BaseOptions.Delegate.CPU), running_mode=RunningMode.IMAGE, min_detection_confidence=0.5, min_suppression_threshold=0.3)
    with FaceDetector.create_from_options(options) as detector:
        result = detector.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
        regions = []
        for detection in result.detections[:256]:
            if len(detection.categories) != 1:
                raise ValueError("invalid_vision_result")
            box = detection.bounding_box
            value = region({"x": box.origin_x, "y": box.origin_y, "width": box.width, "height": box.height}, float(detection.categories[0].score), rgb.shape[1], rgb.shape[0])
            if value is not None:
                regions.append(value)
        return regions
