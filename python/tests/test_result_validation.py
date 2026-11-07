import hashlib
import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from studio_vision.people import validate_detections
from studio_vision.segmentation import category_foreground
from studio_vision.mask_policy import automatic_mask
from studio_vision.worker import allowed_roles, validate_stage_result

class ResultTests(unittest.TestCase):
    def test_evaluation_comparator_has_face_only_roles(self):
        self.assertEqual(allowed_roles(["exclusion_review"], "blazeface"), ["blazeface"])
        with self.assertRaises(ValueError):
            allowed_roles(["crop_review"], "unknown")
    def test_shared_node_mask_vectors(self):
        vectors = json.loads(pathlib.Path(__file__).with_name("mask-golden.json").read_text())
        for vector in vectors:
            raw = bytearray(vector["width"] * vector["height"])
            for index in vector["foregroundIndices"]: raw[index] = 255
            result = automatic_mask(raw, vector["width"], vector["height"], vector["boxes"])
            self.assertEqual(result.hex(), vector["expectedHex"], vector["name"])
            self.assertEqual(hashlib.sha256(result).hexdigest(), vector["sha256"])

    def test_crop_only_never_loads_person_models(self):
        self.assertEqual(allowed_roles(["crop_review"]), ["yunet"])
        self.assertEqual(allowed_roles(["exclusion_review"]), ["yunet", "person", "segment"])
        with self.assertRaises(ValueError):
            allowed_roles(["identity"])

    def test_person_native_cap_survives_filtering(self):
        detections = [{"index": 1, "label": "bicycle", "score": 0.8, "box": {"x": 0, "y": 0, "width": 4, "height": 4}} for _ in range(24)]
        detections.append({"index": 0, "label": "person", "score": 0.8, "box": {"x": 0, "y": 0, "width": 4, "height": 4}})
        result = validate_detections(detections, 8, 6)
        self.assertEqual(len(result["regions"]), 1)
        self.assertEqual(result["reasonCodes"], ["native_person_limit"])
        self.assertNotIn("bicycle", str(result))
        detections[-1]["score"] = float("nan")
        with self.assertRaises(ValueError):
            validate_detections(detections, 8, 6)

    def test_failed_segmentation_does_not_become_an_empty_success(self):
        with self.assertRaises(ValueError):
            validate_stage_result({"completeness": "proposed", "reasonCodes": ["segmentation_failed"], "maskReady": False}, True)
        validate_stage_result({"completeness": "incomplete", "reasonCodes": ["segmentation_failed"], "maskReady": False}, True)

    def test_categories_and_non_square_nearest_neighbor_mapping(self):
        self.assertEqual(category_foreground(bytes([0, 1, 2, 3, 4, 5]), 3, 2, 6, 2), bytes([0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]))
        with self.assertRaises(ValueError):
            category_foreground(bytes([6]), 1, 1, 1, 1)

    def test_automatic_margin_matches_the_node_golden(self):
        raw = bytearray(21); raw[10] = 255
        expected = bytes([0, 255, 255, 255, 255, 255, 0] * 3)
        self.assertEqual(automatic_mask(raw, 7, 3, []), expected)
        self.assertEqual(hashlib.sha256(automatic_mask(raw, 7, 3, [])).hexdigest(), hashlib.sha256(expected).hexdigest())

if __name__ == "__main__":
    unittest.main()
