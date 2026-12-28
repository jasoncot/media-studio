import hashlib
import importlib.metadata
import json
import os
import pathlib
import platform
import re
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from studio_vision.protocol import commands, send, artifact

def allowed_roles(purposes, detector="yunet"):
    if not isinstance(purposes, list) or not purposes or len(set(purposes)) != len(purposes) or any(value not in ("crop_review", "exclusion_review") for value in purposes):
        raise ValueError("invalid_vision_request")
    if detector not in ("yunet", "blazeface"):
        raise ValueError("invalid_vision_request")
    if detector == "blazeface":
        return ["blazeface"]
    return ["yunet", "person", "segment"] if "exclusion_review" in purposes else ["yunet"]

def validate_stage_result(result, exclusion):
    reasons = result["reasonCodes"]
    if result["completeness"] != ("incomplete" if reasons else "proposed") or result["maskReady"] != (exclusion and not reasons):
        raise ValueError("invalid_vision_result")

def main():
    import cv2
    import numpy as np
    cv2.setNumThreads(1); cv2.ocl.setUseOpenCL(False)
    identity = json.loads(sys.argv[1])
    status = pathlib.Path("/proc/self/status").read_text()
    namespaces = {name: os.readlink("/proc/self/ns/" + name) for name in ("mnt", "net", "pid", "user", "ipc", "uts", "cgroup")}
    cap = re.search(r"^CapEff:\s+(\S+)", status, re.M)
    versions = {name: importlib.metadata.version(name) for name in ("opencv-contrib-python", "numpy", "mediapipe")}
    send(sys.stdout.buffer, identity, "hello", {"runtime": "python", "pythonVersion": platform.python_version(), "codeSha256": hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest(), "namespaces": namespaces, "capEff": cap.group(1) if cap else None, "noNewPrivileges": bool(re.search(r"^NoNewPrivs:\s+1$", status, re.M)), "packageVersions": versions, "opencvVersion": cv2.__version__, "opencvThreads": cv2.getNumThreads(), "opencl": cv2.ocl.useOpenCL(), "delegate": "CPU"})
    init, ended, completed = None, False, False
    for message in commands(sys.stdin.buffer, identity):
        if completed:
            if message["type"] != "execute" or message["payload"] != {"operation": "evaluation_release"}:
                raise ValueError("invalid_vision_request")
            break
        if message["type"] == "init": init = message["payload"]; continue
        if message["type"] == "batch_end" and message["payload"] == {"count": 0, "digest": hashlib.sha256(b"[]").hexdigest()}: ended = True; continue
        if message["type"] != "execute" or message["payload"] != {"operation": "vision"} or not ended or not init or init.get("kind") != "vision" or init.get("inputPath") != "/input":
            raise ValueError("invalid_vision_request")
        detector = init.get("evaluationDetector", "yunet")
        if detector != "yunet" and not init.get("evaluation"):
            raise ValueError("invalid_vision_request")
        roles = allowed_roles(init["purposes"], detector)
        width, height = init["width"], init["height"]
        if any(isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 1280 for value in (width, height)):
            raise ValueError("invalid_vision_request")
        raw = pathlib.Path("/input").read_bytes()
        if len(raw) != width * height * 3:
            raise ValueError("invalid_vision_request")
        rgb = np.frombuffer(raw, dtype=np.uint8).reshape((height, width, 3))
        if "recognitionTarget" in init:
            from studio_vision.recognition import recognize
            result = recognize(rgb, init)
            send(sys.stdout.buffer, identity, "result", result)
            if init.get("evaluation"):
                completed = True
                continue
            break
        from studio_vision import faces
        face_regions, person_regions, reasons, loaded, timings = [], [], [], [], {}
        stage_began = time.perf_counter()
        try:
            loaded.append(detector)
            if detector == "blazeface":
                from studio_vision import blazeface
                face_regions = blazeface.detect(rgb, init["modelSpecs"][detector])
            else:
                face_regions = faces.detect(rgb, init["modelSpecs"][detector])
            if len(face_regions) == 256: reasons.append("face_limit")
        except Exception as error:
            sys.stderr.write(f"face_failed:{type(error).__name__}:{str(error)[:1024]}\n"); reasons.append("face_failed")
        finally:
            timings["face"] = (time.perf_counter() - stage_began) * 1000
        mask = None
        if "person" in roles:
            from studio_vision import people, segmentation
            stage_began = time.perf_counter()
            try:
                loaded.append("person"); result = people.detect(rgb, init["modelSpecs"]["person"])
                person_regions = result["regions"]; reasons.extend(result["reasonCodes"])
            except Exception as error:
                sys.stderr.write(f"person_failed:{type(error).__name__}:{str(error)[:1024]}\n"); reasons.append("person_failed")
            finally:
                timings["person"] = (time.perf_counter() - stage_began) * 1000
            stage_began = time.perf_counter()
            try:
                loaded.append("segment"); mask = segmentation.segment(rgb, init["modelSpecs"]["segment"])
            except Exception as error:
                sys.stderr.write(f"segmentation_failed:{type(error).__name__}:{str(error)[:1024]}\n"); reasons.append("segmentation_failed")
            finally:
                timings["segment"] = (time.perf_counter() - stage_began) * 1000
        result = {"completeness": "incomplete" if reasons else "proposed", "reasonCodes": reasons, "maskReady": "segment" in roles and not reasons, "loadedRoles": loaded, "timingsMs": timings}
        validate_stage_result(result, "segment" in roles)
        for role, regions in (("face", face_regions), ("person", person_regions)):
            for offset in range(0, len(regions), 32): send(sys.stdout.buffer, identity, "regions", {"role": role, "regions": regions[offset:offset + 32]})
        if result["maskReady"]:
            from studio_vision.mask_policy import automatic_mask
            pixels = automatic_mask(mask, width, height, [region["box"] for region in face_regions + person_regions])
            artifact(sys.stdout.buffer, identity, init["maskOutputId"], pixels, {"role": "mask", "kind": "mask_work", "encoding": "mask8", "width": width, "height": height, "pixelsSha256": hashlib.sha256(pixels).hexdigest()})
        send(sys.stdout.buffer, identity, "result", result)
        if init.get("evaluation"):
            completed = True
            continue
        break

if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
