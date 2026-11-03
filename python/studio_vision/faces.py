from studio_vision.result_validation import model_asset, region

def detect(rgb, settings):
    import cv2
    height, width = rgb.shape[:2]
    detector = cv2.FaceDetectorYN.create(model_asset(settings), "", (width, height), 0.6, 0.3, 5000, cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU)
    _, rows = detector.detect(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    result = []
    for row in [] if rows is None else rows:
        value = region({"x": float(row[0]), "y": float(row[1]), "width": float(row[2]), "height": float(row[3])}, float(row[-1]), width, height)
        if value is not None:
            result.append(value)
    return sorted(result, key=lambda value: -value["score"])[:256]
