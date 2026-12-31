"""BatVision's panel finder (D136). Internal to the server, never exposed.

POST /pages {"right_to_left": true, "pages": ["<base64 picture>", ...]}
  -> 200 {"pages": [[[left, top, width, height], ...], ...]}, panels in reading order,
     from 0 to 1 of the page. A page that isn't a picture has none.
  -> 503 {"problem": "gpu_busy"}: ask again later.
GET /health -> {"problem": null | "gpu_busy"}

The model lives in a process of its own, started when a page comes and ended a while after
the last one: in between, the graphics card is all for others. Without an NVIDIA card, it
works on the processor.
"""

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

PORT = int(os.environ.get("PANELS_PORT", "8421"))
# What the model takes at its highest, and some room.
NEEDED_GB = float(os.environ.get("PANELS_VRAM_GB", "1.5"))
IDLE_S = float(os.environ.get("PANELS_IDLE_SECONDS", "60"))
LARGEST_REQUEST = 512 * 1024 * 1024


def log(*words):
    print(*words, file=sys.stderr, flush=True)


class GpuBusy(Exception):
    """Something else fills the graphics card's memory."""


def room():
    """Whether the model fits on the graphics card now. Without one, it doesn't need it."""
    if not shutil.which("nvidia-smi"):
        return True
    out = subprocess.run(
        ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
        capture_output=True,
        text=True,
        check=True,
        timeout=20,
    ).stdout
    # The first card: the one the model goes to.
    return float(out.split()[0]) / 1024 >= NEEDED_GB


class Finder:
    def __init__(self):
        self.process = None
        # One request at a time.
        self.lock = threading.Lock()
        self.used_at = time.monotonic()

    def running(self):
        return self.process is not None and self.process.poll() is None

    def problem(self):
        return None if self.lock.locked() or self.running() or room() else "gpu_busy"

    def _line(self):
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f"the finder stopped (exit code {self.process.wait()})")
        return json.loads(line)

    def _wake(self):
        if self.running():
            return
        self._sleep()
        if not room():
            raise GpuBusy
        began = time.monotonic()
        self.process = subprocess.Popen(
            [sys.executable, str(Path(__file__).with_name("finder.py"))],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self._line()
        log(f"model loaded in {time.monotonic() - began:.1f} s")

    def _sleep(self):
        if self.process is None:
            return
        self.process.kill()
        self.process.wait()
        self.process.stdin.close()
        self.process.stdout.close()
        self.process = None

    def pages(self, request):
        with self.lock:
            try:
                self._wake()
                self.process.stdin.write(json.dumps(request) + "\n")
                self.process.stdin.flush()
                answer = self._line()
                if "ok" in answer:
                    return answer["ok"]
                if answer["busy"]:
                    raise GpuBusy
                raise RuntimeError(answer["error"])
            except Exception:
                # Out of memory, or the process gone: the next pages start afresh.
                self._sleep()
                raise
            finally:
                self.used_at = time.monotonic()

    def watch(self):
        while True:
            time.sleep(5)
            with self.lock:
                if self.process and time.monotonic() - self.used_at > IDLE_S:
                    self._sleep()
                    log("idle: model unloaded")


finder = Finder()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if urlsplit(self.path).path != "/health":
            return self.reply(404, {})
        self.reply(200, {"problem": finder.problem()})

    def do_POST(self):
        size = int(self.headers.get("Content-Length") or 0)
        if urlsplit(self.path).path != "/pages":
            self.close_connection = True
            return self.reply(404, {})
        if not 0 < size <= LARGEST_REQUEST:
            self.close_connection = True
            return self.reply(413, {"error": "too large"})
        try:
            body = json.loads(self.rfile.read(size))
            request = {
                "right_to_left": bool(body["right_to_left"]),
                "pages": [str(page) for page in body["pages"]],
            }
        except (ValueError, KeyError, TypeError) as error:
            return self.reply(400, {"error": f"{type(error).__name__}: {error}"})
        began = time.monotonic()
        try:
            pages = finder.pages(request)
            count = sum(len(panels) for panels in pages)
            log(f"{len(pages)} pages, {count} panels in {time.monotonic() - began:.1f} s")
            self.reply(200, {"pages": pages})
        except GpuBusy:
            self.reply(503, {"problem": "gpu_busy"})
        except Exception as error:
            log("failed:", error)
            self.reply(500, {"error": str(error)})

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    threading.Thread(target=finder.watch, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
