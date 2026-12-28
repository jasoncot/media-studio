"""Evaluation-only local recognition; identity decisions belong to measured policy."""
import math
from studio_vision.result_validation import model_asset


def finite_numbers(values):
    return all(not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v) for v in values)


def target_box(init, width, height):
    box = init.get("recognitionTarget")
    if init.get("evaluation") is not True or "crop_review" not in init.get("purposes", []):
        raise ValueError("recognition_evaluation_only")
    if not isinstance(box, dict) or set(box) != {"x", "y", "width", "height"} or not finite_numbers(box.values()):
        raise ValueError("invalid_recognition_target")
    x, y, w, h = (box[k] for k in ("x", "y", "width", "height"))
    if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > width or y + h > height:
        raise ValueError("invalid_recognition_target")
    return math.floor(x), math.floor(y), math.ceil(x + w), math.ceil(y + h)


def select_face(rows, width, height):
    if not rows:
        return None
    if len(rows) != 1:
        raise ValueError("ambiguous_face")
    row = rows[0]
    if len(row) != 15 or not finite_numbers(row) or row[2] <= 0 or row[3] <= 0 or not 0 <= row[14] <= 1:
        raise ValueError("invalid_face")
    # Never align landmarks from a different or truncated appearance outside the authorized crop.
    if any(not 0 <= row[i] < width or not 0 <= row[i + 1] < height for i in range(4, 14, 2)):
        raise ValueError("invalid_landmarks")
    return row


def finite_embedding(values):
    if len(values) != 128 or not finite_numbers(values) or not any(v != 0 for v in values):
        raise ValueError("invalid_embedding")
    return values


def recognize(rgb, init):
    import cv2
    import numpy as np
    height, width = rgb.shape[:2]
    left, top, right, bottom = target_box(init, width, height)
    image = cv2.cvtColor(rgb[top:bottom, left:right], cv2.COLOR_RGB2BGR)
    h, w = image.shape[:2]
    detector = cv2.FaceDetectorYN.create(model_asset(init["modelSpecs"]["yunet"]), "", (w, h),
        0.6, 0.3, 5000, cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU)
    _, rows = detector.detect(image)
    try:
        row = select_face([] if rows is None else rows.tolist(), w, h)
    except ValueError as error:
        return {"schema": 1, "status": "review", "reason": str(error)}
    if row is None:
        return {"schema": 1, "status": "review", "reason": "face_not_redetected"}
    recognizer = cv2.FaceRecognizerSF.create(model_asset(init["modelSpecs"]["sface"]), "",
        cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU)
    aligned = recognizer.alignCrop(image, np.asarray(row, dtype=np.float32))
    features = finite_embedding(recognizer.feature(aligned).reshape(-1).astype(float).tolist())
    sharpness = float(cv2.Laplacian(cv2.cvtColor(aligned, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var())
    return {"schema": 1, "status": "embedded", "modelDigest": init["modelSpecs"]["sface"]["sha256"],
        "embedding": features, "quality": {"faceWidth": row[2], "faceHeight": row[3],
        "sharpness": sharpness, "clipped": row[0] < 0 or row[1] < 0 or row[0]+row[2] > w or row[1]+row[3] > h,
        "detectorScore": row[14]}}
