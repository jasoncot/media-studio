import hashlib
import math
import pathlib

def model_asset(settings):
    path = pathlib.Path(settings["path"])
    data = path.read_bytes()
    if len(data) != settings["bytes"] or hashlib.sha256(data).hexdigest() != settings["sha256"]:
        raise ValueError("model_integrity_failed")
    return str(path)

def region(box, score, width, height):
    if not isinstance(box, dict) or set(box) != {"x", "y", "width", "height"}:
        raise ValueError("invalid_vision_result")
    values = [box[key] for key in ("x", "y", "width", "height")] + [score]
    if any(isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) for value in values) or box["width"] <= 0 or box["height"] <= 0 or not 0 <= score <= 1:
        raise ValueError("invalid_vision_result")
    left, top = max(0, box["x"]), max(0, box["y"])
    right, bottom = min(width, box["x"] + box["width"]), min(height, box["y"] + box["height"])
    if right <= left or bottom <= top:
        return None
    return {"box": {"x": left, "y": top, "width": right - left, "height": bottom - top}, "score": score}
