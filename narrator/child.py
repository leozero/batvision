"""A process that answers one JSON line per JSON line. Models live in such processes, so
that ending one gives the graphics card back whole."""

import json
import os
import sys
import traceback

# Taken before any library is loaded: they print as they like, and that goes to the logs.
out = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)


def answer(handle):
    """Runs `handle(request) -> answer` on every line."""
    out.write('{"ready": true}\n')
    out.flush()
    for line in sys.stdin:
        try:
            result = {"ok": handle(json.loads(line))}
        except Exception as error:
            traceback.print_exc()
            busy = "out of memory" in str(error).lower()
            result = {"error": f"{type(error).__name__}: {error}"[:500], "busy": busy}
        out.write(json.dumps(result) + "\n")
        out.flush()
