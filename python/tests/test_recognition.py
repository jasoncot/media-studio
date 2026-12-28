import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from studio_vision.recognition import target_box, select_face, finite_embedding


class RecognitionTests(unittest.TestCase):
    def test_target_must_be_an_authorized_evaluation_crop(self):
        init = {"evaluation": True, "purposes": ["crop_review"],
                "recognitionTarget": {"x": 1.5, "y": 2, "width": 10, "height": 12}}
        self.assertEqual(target_box(init, 100, 100), (1, 2, 12, 14))
        for change in ({"evaluation": False}, {"purposes": ["exclusion_review"]},
                       {"recognitionTarget": {"x": -1, "y": 0, "width": 10, "height": 10}}):
            with self.assertRaises(ValueError):
                target_box({**init, **change}, 100, 100)

    def test_ambiguous_or_missing_faces_do_not_produce_embeddings(self):
        row = [0, 0, 20, 20, 5, 5, 15, 5, 10, 10, 5, 15, 15, 15, .99]
        self.assertIsNone(select_face([], 20, 20))
        self.assertEqual(select_face([row], 20, 20), row)
        with self.assertRaisesRegex(ValueError, "ambiguous_face"):
            select_face([row, row], 20, 20)
        with self.assertRaises(ValueError):
            select_face([[float("nan")] * 15], 20, 20)

    def test_alignment_requires_landmarks_inside_the_selected_crop(self):
        row = [0, 0, 20, 20, -1, 5, 15, 5, 10, 10, 5, 15, 15, 15, .99]
        with self.assertRaisesRegex(ValueError, "invalid_landmarks"):
            select_face([row], 20, 20)

    def test_embeddings_are_finite_fixed_length_and_nonzero(self):
        values = [1.] + [0.] * 127
        self.assertEqual(finite_embedding(values), values)
        for bad in ([1., 0.], [0.] * 128, [float("nan")] * 128):
            with self.assertRaises(ValueError):
                finite_embedding(bad)


if __name__ == "__main__":
    unittest.main()
