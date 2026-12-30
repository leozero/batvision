"""BatVision's narrator: reads comics' pages aloud. Internal to the server, never exposed.

POST /pages {"language": "fr", "right_to_left": true, "pages": ["<base64 picture>", ...]}
  -> 200 {"pages": [{"panels": [[left, top, width, height], ...],
                     "lines": [{"panel": 0, "box": [...], "text": "...", "mp3": "<base64>"}]}]}
  A few pages at once: the models work on their lines together, almost twice as fast.
  A page that isn't a picture comes back empty.
  -> 503 {"problem": "starting" | "gpu_busy"}: ask again later.
GET /health -> {"problem": null | "starting" | "gpu_busy"}

Standard library only: the models and their libraries live in two processes, started
when a page comes and ended a while after the last one. In between, the graphics card
is all for others.
"""

import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).parent
HOME = Path(os.environ.get("NARRATOR_HOME", "/models"))
PORT = int(os.environ.get("NARRATOR_PORT", "8421"))
# What both processes take at their highest, and some room.
NEEDED_GB = float(os.environ.get("NARRATOR_VRAM_GB", "13.5"))
IDLE_S = float(os.environ.get("NARRATOR_IDLE_SECONDS", "90"))
LARGEST_REQUEST = 256 * 1024 * 1024
PARTS = ("reader", "voice")


def log(*words):
    print(*words, file=sys.stderr, flush=True)


class Unavailable(Exception):
    """Not now: "starting" or "gpu_busy"."""


class Part:
    """One of the two processes."""

    def __init__(self, name):
        self.name = name
        self.process = None

    def start(self):
        python = HOME / f"venv-{self.name}" / "bin" / "python"
        self.process = subprocess.Popen(
            [python, str(HERE / self.name / "main.py")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env={
                **os.environ,
                "HF_HOME": str(HOME / "hf"),
                "TOKENIZERS_PARALLELISM": "false",
                # Memory given back between batches: 8 GB for the voice instead of 11.
                "PYTORCH_ALLOC_CONF": "expandable_segments:True",
            },
        )

    def running(self):
        return self.process is not None and self.process.poll() is None

    def _line(self):
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f"{self.name} stopped (exit code {self.process.wait()})")
        return json.loads(line)

    def wait_ready(self):
        self._line()

    def ask(self, request):
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        answer = self._line()
        if "ok" in answer:
            return answer["ok"]
        if answer["busy"]:
            raise Unavailable("gpu_busy")
        raise RuntimeError(f"{self.name}: {answer['error']}")

    def stop(self):
        if self.process is None:
            return
        self.process.kill()
        self.process.wait()
        self.process.stdin.close()
        self.process.stdout.close()
        self.process = None


def free_gb():
    out = subprocess.run(
        ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
        capture_output=True,
        text=True,
        check=True,
        timeout=20,
    ).stdout
    return max(float(line) for line in out.split()) / 1024


class Narrator:
    def __init__(self):
        self.parts = {name: Part(name) for name in PARTS}
        # One request at a time.
        self.lock = threading.Lock()
        self.installed = False
        self.used_at = time.monotonic()

    def install(self):
        """The libraries go in the volume with the models: 10 GB that aren't in the image.
        Nothing is downloaded again as long as the lock files don't change."""
        while not self.installed:
            try:
                for name in PARTS:
                    log("installing", name)
                    subprocess.run(
                        ["uv", "sync", "--frozen", "--project", str(HERE / name)],
                        check=True,
                        env={
                            **os.environ,
                            "UV_PROJECT_ENVIRONMENT": str(HOME / f"venv-{name}"),
                            "UV_CACHE_DIR": str(HOME / "uv"),
                            "UV_PYTHON_INSTALL_DIR": str(HOME / "python"),
                        },
                        stdout=sys.stderr,
                    )
                self.installed = True
                log("ready")
            except (OSError, subprocess.CalledProcessError) as error:
                log("installation failed, again in a minute:", error)
                time.sleep(60)

    def problem(self):
        if not self.installed:
            return "starting"
        if self.lock.locked() or all(p.running() for p in self.parts.values()):
            return None
        return None if free_gb() >= NEEDED_GB else "gpu_busy"

    def _wake(self):
        if not self.installed:
            raise Unavailable("starting")
        if all(p.running() for p in self.parts.values()):
            return
        self._sleep()
        if free_gb() < NEEDED_GB:
            raise Unavailable("gpu_busy")
        began = time.monotonic()
        for part in self.parts.values():
            part.start()
        for part in self.parts.values():
            part.wait_ready()
        log(f"models loaded in {time.monotonic() - began:.0f} s")

    def _sleep(self):
        for part in self.parts.values():
            part.stop()

    def pages(self, request):
        with self.lock:
            try:
                self._wake()
                pages = self.parts["reader"].ask(request)
                lines = [line for page in pages for line in page["lines"]]
                if lines:
                    sounds = self.parts["voice"].ask(
                        {"language": request["language"], "lines": [line["text"] for line in lines]}
                    )
                    for line, sound in zip(lines, sounds, strict=True):
                        line["mp3"] = sound
                return pages
            except Exception:
                # Out of memory, or a process gone: the next pages start afresh.
                self._sleep()
                raise
            finally:
                self.used_at = time.monotonic()

    def watch(self):
        while True:
            time.sleep(5)
            with self.lock:
                idle = time.monotonic() - self.used_at
                if idle > IDLE_S and any(p.process for p in self.parts.values()):
                    self._sleep()
                    log("idle: graphics card given back")


narrator = Narrator()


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
        self.reply(200, {"problem": narrator.problem()})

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
                "language": str(body["language"]),
                "right_to_left": bool(body["right_to_left"]),
                "pages": [str(page) for page in body["pages"]],
            }
        except (ValueError, KeyError, TypeError) as error:
            return self.reply(400, {"error": f"{type(error).__name__}: {error}"})
        began = time.monotonic()
        try:
            pages = narrator.pages(request)
            count = sum(len(page["lines"]) for page in pages)
            log(f"{len(pages)} pages, {count} lines in {time.monotonic() - began:.1f} s")
            self.reply(200, {"pages": pages})
        except Unavailable as reason:
            self.reply(503, {"problem": str(reason)})
        except Exception as error:
            log("failed:", error)
            self.reply(500, {"error": str(error)})

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    threading.Thread(target=narrator.install, daemon=True).start()
    threading.Thread(target=narrator.watch, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
