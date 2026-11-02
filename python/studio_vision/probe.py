import hashlib
import json
import os
import pathlib
import platform
import re
import socket
import sys

# The immutable version directory is selected by the parent, never by input data.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from studio_vision.protocol import commands, send

def denied(path):
    try:
        pathlib.Path(path).write_bytes(b"probe")
        return False
    except OSError:
        return True

def main():
    identity = json.loads(sys.argv[1])
    status = pathlib.Path("/proc/self/status").read_text()
    namespaces = {name: os.readlink("/proc/self/ns/" + name) for name in ("mnt", "net", "pid", "user", "ipc", "uts", "cgroup")}
    cap = re.search(r"^CapEff:\s+(\S+)", status, re.M)
    send(sys.stdout.buffer, identity, "hello", {"runtime": "python", "pythonVersion": platform.python_version(), "codeSha256": hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest(), "namespaces": namespaces, "capEff": cap.group(1) if cap else None, "noNewPrivileges": bool(re.search(r"^NoNewPrivs:\s+1$", status, re.M))})
    init = {}
    for message in commands(sys.stdin.buffer, identity):
        if message["type"] == "init":
            init = message["payload"]
            continue
        payload = message["payload"]
        if message["type"] != "execute" or payload.get("operation") != "inspect":
            raise ValueError("invalid_probe_operation")
        mounts = [line.split(" ") for line in pathlib.Path("/proc/self/mountinfo").read_text().splitlines()]
        def readonly(path):
            candidates = [row for row in mounts if path == row[4] or path.startswith(row[4].rstrip("/") + "/")]
            return bool(candidates and "ro" in max(candidates, key=lambda row: len(row[4]))[5].split(","))
        tmp = next((row for row in mounts if row[4] == "/tmp"), None)
        size = re.search(r"\bsize=(\d+)([kmg]?)(?:,|$)", " ".join(tmp or []))
        tmp_bounded = bool(tmp and tmp[tmp.index("-") + 1] == "tmpfs" and size and int(size.group(1)) * 1024 ** {"": 0, "k": 1, "m": 2, "g": 3}[size.group(2)] == 67_108_864)
        special = {"/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty"}
        writable = [row[4] for row in mounts if "rw" in row[5].split(",") and row[4] not in special and not (row[4] == "/dev/pts" and row[row.index("-") + 1] == "devpts")]
        private_denied = True
        try:
            pathlib.Path(payload.get("forbiddenPath", "/studio-private-database")).read_bytes()
            private_denied = False
        except OSError:
            pass
        network_denied = True
        try:
            with socket.create_connection(("127.0.0.1", payload.get("hostPort", 1)), timeout=0.2):
                network_denied = False
        except OSError:
            pass
        tmp_limit = False
        if payload.get("hostPort"):
            try:
                with open("/tmp/space", "xb") as file:
                    for _ in range(65):
                        file.write(bytes([1]) * 1_048_576)
            except OSError as error:
                tmp_limit = error.errno == 28
            finally:
                pathlib.Path("/tmp/space").unlink(missing_ok=True)
        source_ro = init.get("inputPath") == "/input" and readonly("/input") and denied("/input")
        send(sys.stdout.buffer, identity, "result", {"rootReadOnly": readonly("/") and denied("/probe"), "runtimeReadOnly": readonly(init["runtimeRoot"]), "inputReadOnly": source_ro, "modelsReadOnly": bool(init.get("modelInput") and source_ro), "privateFilesDenied": private_denied, "environmentClean": not any(re.search(r"SECRET|TOKEN|DBUS|^HOME$", key) for key in os.environ), "tmpBounded": tmp_bounded, "tmpLimit": tmp_limit, "onlyPrivateTmpWritable": writable == ["/tmp"], "writableMounts": writable, "gpuDenied": not any(name == "dri" or name.startswith("nvidia") for name in os.listdir("/dev")), "networkDenied": network_denied})
        break

if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
