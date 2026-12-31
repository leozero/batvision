"""Finds the panels of pages: one JSON line of answer per JSON line asked. The model lives
in this process, so that ending it gives the graphics card back whole."""

import json
import os
import shutil
import sys
import traceback

# Taken before any library is loaded: they print as they like, and that goes to the logs.
out = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)

import base64
import io

import numpy as np
import onnxruntime
from PIL import Image

from layout import panel_order, without_repeats

# What the model looks at, whatever the page's size.
SIDE = 576
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
SURE = 0.4


def load():
    if not shutil.which("nvidia-smi"):
        providers = ["CPUExecutionProvider"]
    else:
        # NVIDIA's libraries come with Python's.
        onnxruntime.preload_dlls()
        # Memory taken as needed, rather than twice as much each time.
        providers = [("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested"})]
    net = onnxruntime.InferenceSession(os.environ["PANELS_MODEL"], providers=providers)
    if len(providers[0]) == 2 and "CUDAExecutionProvider" not in net.get_providers():
        # Without this, all the work would silently go to the processor.
        raise RuntimeError("the graphics card is there but can't be used")
    return net


def open_page(data):
    """The page as the model wants it, and its size. None when it isn't a picture: the
    other pages are still looked at."""
    try:
        page = Image.open(io.BytesIO(base64.b64decode(data)))
        size = page.size
        # A JPEG is read at a fraction of its size, several times faster.
        page.draft("RGB", (2 * SIDE, 2 * SIDE))
        small = page.convert("RGB").resize((SIDE, SIDE), Image.BILINEAR)
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        print("unreadable page:", error)
        return None
    return small, size


def find(net, page, right_to_left):
    """The page's panels in reading order, as [left, top, width, height], from 0 to 1."""
    small, (width, height) = page
    batch = ((np.asarray(small, np.float32) / 255 - MEAN) / STD).transpose(2, 0, 1)[None]
    boxes, logits = net.run(None, {"input": batch})
    scores = 1 / (1 + np.exp(-logits[0][:, 1]))
    sides = (width, height, width, height)
    found = []
    for (x, y, w, h), score in zip(boxes[0].tolist(), scores.tolist(), strict=True):
        if score > SURE:
            edges = (x - w / 2, y - h / 2, x + w / 2, y + h / 2)
            found.append([min(max(e, 0), 1) * s for e, s in zip(edges, sides, strict=True)])
    return [
        [
            round(left / width, 4),
            round(top / height, 4),
            round((right - left) / width, 4),
            round((bottom - top) / height, 4),
        ]
        for left, top, right, bottom in panel_order(without_repeats(found), right_to_left)
    ]


def answer(net, request):
    pages = [open_page(data) for data in request["pages"]]
    return [find(net, page, request["right_to_left"]) if page else [] for page in pages]


def say(message):
    out.write(json.dumps(message) + "\n")
    out.flush()


if __name__ == "__main__":
    net = load()
    say({"ready": True})
    for line in sys.stdin:
        try:
            say({"ok": answer(net, json.loads(line))})
        except Exception as error:
            traceback.print_exc()
            busy = any(w in str(error).lower() for w in ("out of memory", "failed to allocate"))
            say({"error": f"{type(error).__name__}: {error}"[:500], "busy": busy})
