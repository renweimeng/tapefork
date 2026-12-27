"""Run the optional Qwen3-4B check in a temporary private working directory."""
from contextlib import contextmanager
import argparse
import json
import os
from pathlib import Path
import re
import signal
import sys
import socket
import subprocess
import tempfile
import time
import urllib.request

parser = argparse.ArgumentParser()
parser.add_argument("--server", required=True, type=Path)
parser.add_argument("--model", required=True, type=Path)
parser.add_argument("--out-dir", required=True, type=Path)
args = parser.parse_args()
args.out_dir.mkdir(mode=0o700, exist_ok=False)
agent = ["--", "node", "examples/manifest-agent.js"]
env = dict(os.environ, CUDA_VISIBLE_DEVICES="", VK_DRIVER_FILES=os.devnull,
           VK_ICD_FILENAMES=os.devnull, OMP_NUM_THREADS="6",
           OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1", NO_PROXY="127.0.0.1")
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def running(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


@contextmanager
def serving(label):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    command = [str(args.server.resolve()), "-m", str(args.model.resolve()),
               "--alias", "Qwen3-4B-Q4_K_M", "--host", "127.0.0.1", "--port", str(port),
               "--device", "none", "--no-op-offload", "-ngl", "0", "-t", "6", "-tb", "6", "-c", "4096", "-np", "1",
               "--threads-http", "2", "--offline", "--no-webui", "--no-slots", "--jinja", "--reasoning", "off"]
    with tempfile.TemporaryFile() as log:
        proc = subprocess.Popen(command, stdout=log, stderr=log, env=env,
                                start_new_session=True)
        try:
            started = time.monotonic()
            while time.monotonic() - started < 75:
                if proc.poll() is not None:
                    raise RuntimeError("model exited during load")
                try:
                    with opener.open(url + "/health", timeout=1) as res:
                        if res.status == 200:
                            break
                except OSError:
                    time.sleep(0.2)
            else:
                raise RuntimeError("model not ready")
            print(label, "CPU ready", flush=True)
            yield url
        finally:
            if proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            assert not running(port)
            log.seek(0)
            logs = log.read().decode("utf8", errors="replace")
            reqs = sum("launch_slot_" in row and "processing task," in row for row in logs.splitlines())
            print(label, "process exited, port closed, model task starts", reqs, flush=True)
            if not reqs or proc.returncode not in (0, -signal.SIGTERM):
                print("server diagnostic categories", [k for k in
                      ("invalid argument", "error while loading", "failed to load", "cannot open",
                       "Permission denied", "SIGILL", "not found") if k in logs])
    assert reqs == (3 if label == "record" else 2), "verify llama.cpp task log format"


def cli(*argv, variant=None, driver="sdk"):
    command = ["node", "bin/tapefork.js", *map(str, argv), "--json"]
    if variant:
        command.extend([*agent, variant, driver])
    start = time.monotonic()
    run = subprocess.run(command, capture_output=True, timeout=330, env=env)
    wall = round((time.monotonic() - start) * 1000)
    if run.returncode:
        msg = run.stderr.decode(errors="replace")
        print("CLI failure", re.findall(r"tapefork +/ +([A-Z_0-9]+(?: at step [0-9]+)?)", msg))
        raise RuntimeError("CLI stopped")
    obj = json.loads(run.stdout)
    if variant:
        print(argv[0], variant, driver, wall, "ms wall", obj, flush=True)
    return obj


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
    a = args.out_dir / "base.tape.json"
    b = args.out_dir / "branch.tape.json"
    with serving("record") as origin:
        r = cli("record", a, "--upstream", origin, variant="base")
        assert r["live"]["steps"] == 3
    parent = a.read_bytes()
    for driver in ["sdk", "native"]:
        p = cli("replay", a, variant="base", driver=driver)
        assert p["live"]["steps"] == 0 and p["reused"]["steps"] == 3
    with serving("fork") as origin:
        f = cli("fork", a, "--out", b, "--from-step", 2, "--upstream", origin, variant="branch")
        assert f["live"]["steps"] == 2 and f["reused"]["steps"] == 1
    assert a.read_bytes() == parent
    offline = cli("replay", b, variant="branch", driver="native")
    assert offline["live"]["steps"] == 0 and offline["reused"]["steps"] == 3
    diff = cli("diff", a, b)
    assert diff["firstChange"] == 2 and diff["reusedSteps"] == 1
    assert diff["rows"][1]["calls"][0]["nameChanged"]
    assert diff["rows"][1]["calls"][0]["argument"] == "$.arguments.pkg"
    print("verified", json.dumps(diff, ensure_ascii=False))
