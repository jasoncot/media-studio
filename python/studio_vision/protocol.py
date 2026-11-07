import hashlib
import json
import re
import struct

TYPES = {"hello", "init", "batch", "batch_end", "execute", "artifact_begin", "artifact_end", "regions", "result", "failure"}
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

class ProtocolError(ValueError):
    pass

def validate(value, expected=None):
    if not isinstance(value, dict) or set(value) != {"protocol", "domain", "studioId", "jobId", "attemptId", "entryId", "runId", "type", "payload"}:
        raise ProtocolError("analysis_protocol_error")
    is_uuid = lambda item: isinstance(item, str) and UUID.fullmatch(item) is not None
    if value.get("protocol") != 2 or value.get("domain") != "analysis" or not is_uuid(value.get("studioId")) or not is_uuid(value.get("runId")) or value.get("type") not in TYPES:
        raise ProtocolError("analysis_protocol_error")
    owned = [value.get(key) for key in ("jobId", "attemptId", "entryId")]
    if not (all(item is None for item in owned) or all(is_uuid(item) for item in owned)):
        raise ProtocolError("analysis_protocol_error")
    if expected and any(value.get(key) != expected[key] for key in ("studioId", "jobId", "attemptId", "entryId", "runId")):
        raise ProtocolError("analysis_protocol_error")
    return value

def encode_control(value):
    body = json.dumps(validate(value), ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf8")
    if len(body) > 16_384:
        raise ProtocolError("analysis_protocol_error")
    return struct.pack(">BI", 0, len(body)) + body

def encode_data(value):
    if len(value) > 65_536:
        raise ProtocolError("analysis_protocol_error")
    return struct.pack(">BI", 1, len(value)) + value

def read_exact(source, size, eof=False):
    chunks, count = [], 0
    while count < size:
        data = source.read(size - count)
        if not data:
            if eof and count == 0:
                return None
            raise ProtocolError("analysis_protocol_error")
        chunks.append(data)
        count += len(data)
    return b"".join(chunks)

def read_frames(source, expected):
    while True:
        header = read_exact(source, 5, True)
        if header is None:
            return
        kind, size = struct.unpack(">BI", header)
        if kind not in (0, 1) or size > (16_384 if kind == 0 else 65_536):
            raise ProtocolError("analysis_protocol_error")
        data = read_exact(source, size)
        if kind == 1:
            yield data
        else:
            try:
                value = json.loads(data.decode("utf8"))
            except (UnicodeDecodeError, ValueError) as error:
                raise ProtocolError("analysis_protocol_error") from error
            yield validate(value, expected)

def commands(source, identity):
    initialized, executed, evaluation, released, count = False, False, False, False, 0
    for value in read_frames(source, identity):
        count += 1
        if not isinstance(value, dict) or count > 512:
            raise ProtocolError("analysis_protocol_error")
        if executed:
            if not evaluation or released or value["type"] != "execute" or value["payload"] != {"operation": "evaluation_release"}:
                raise ProtocolError("analysis_protocol_error")
            released = True
            yield value
            continue
        if value["type"] not in ("init", "batch", "batch_end", "execute") or (not initialized and value["type"] != "init") or (initialized and value["type"] == "init"):
            raise ProtocolError("analysis_protocol_error")
        if value["type"] == "init":
            evaluation = isinstance(value["payload"], dict) and value["payload"].get("evaluation") is True
        initialized = True
        executed = value["type"] == "execute"
        yield value

def send(output, identity, kind, payload):
    output.write(encode_control({**identity, "type": kind, "payload": payload}))
    output.flush()

def artifact(output, identity, artifact_id, data, metadata):
    digest = hashlib.sha256(data).hexdigest()
    send(output, identity, "artifact_begin", {**metadata, "id": artifact_id, "bytes": len(data), "sha256": digest})
    for offset in range(0, len(data), 65_536):
        output.write(encode_data(data[offset:offset + 65_536]))
        output.flush()
    send(output, identity, "artifact_end", {"id": artifact_id, "bytes": len(data), "sha256": digest})
