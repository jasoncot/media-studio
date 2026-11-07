import io
import json
import pathlib
import struct
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from studio_vision.protocol import ProtocolError, encode_control, encode_data, read_frames, commands

IDENTITY = {"protocol": 2, "domain": "analysis", "studioId": "10000000-0000-4000-8000-000000000001", "jobId": None, "attemptId": None, "entryId": None, "runId": "20000000-0000-4000-8000-000000000002"}

class ProtocolTests(unittest.TestCase):
    def test_only_evaluation_can_release_once_after_execution(self):
        def control(kind, payload):
            return encode_control({**IDENTITY, "type": kind, "payload": payload})
        init = control("init", {"evaluation": True})
        execute = control("execute", {"operation": "vision"})
        release = control("execute", {"operation": "evaluation_release"})
        self.assertEqual(len(list(commands(io.BytesIO(init + execute + release), IDENTITY))), 3)
        for wire in (control("init", {}) + execute + release, init + execute + release + release):
            with self.assertRaises(ProtocolError):
                list(commands(io.BytesIO(wire), IDENTITY))
    def test_missing_owner_keys_cannot_become_a_probe(self):
        value = {**IDENTITY, "type": "hello", "payload": {}}
        del value["entryId"]
        with self.assertRaises(ProtocolError):
            encode_control(value)

    def test_shared_utf8_golden_frame(self):
        golden = json.loads(pathlib.Path(__file__).with_name("analysis-golden.json").read_text())
        body = golden["body"].encode("utf8")
        self.assertEqual(encode_control(golden["control"]), struct.pack(">BI", 0, len(body)) + body)
        self.assertEqual(list(read_frames(io.BytesIO(encode_control(golden["control"])), IDENTITY)), [golden["control"]])

    def test_oversized_header_fails_without_reading_a_body(self):
        with self.assertRaises(ProtocolError):
            list(read_frames(io.BytesIO(b"\x01\x00\x01\x00\x01"), IDENTITY))
        with self.assertRaises(ProtocolError):
            encode_data(bytes(65_537))

    def test_identity_and_utf8_rejection(self):
        with self.assertRaises(ProtocolError):
            encode_control({**IDENTITY, "protocol": 1, "type": "hello", "payload": {}})
        with self.assertRaises(ProtocolError):
            list(read_frames(io.BytesIO(b"\x00\x00\x00\x00\x01\xff"), IDENTITY))

    def test_partial_headers_cannot_become_empty_success(self):
        with self.assertRaises(ProtocolError):
            list(read_frames(io.BytesIO(b"\x00\x00"), IDENTITY))

if __name__ == "__main__":
    unittest.main()
