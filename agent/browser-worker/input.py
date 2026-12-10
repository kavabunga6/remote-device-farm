"""Strict desktop input allowlist. No caller-provided command or key syntax."""

import subprocess
import threading
import time
from video import CAPTURE


KEYS = {
    "Enter": "Return", "Tab": "Tab", "Backspace": "BackSpace",
    "Escape": "Escape", "PageUp": "Prior", "PageDown": "Next",
    "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left",
    "ArrowRight": "Right", "Home": "Home", "End": "End", "Delete": "Delete",
}


class InputRejected(ValueError):
    pass


class InputExpired(Exception):
    pass


class InputBusy(Exception):
    pass


def command_for(payload):
    if not isinstance(payload, dict):
        raise InputRejected("Expected a JSON object")
    kind = payload.get("kind")
    if kind == "click" and set(payload) == {"kind", "x", "y"}:
        x, y = payload["x"], payload["y"]
        if type(x) is int and type(y) is int and 0 <= x < CAPTURE["width"] and 0 <= y < CAPTURE["height"]:
            return ["mousemove", "--sync", str(x), str(y), "click", "1"]
    elif kind == "text" and set(payload) == {"kind", "text"}:
        text = payload["text"]
        if (isinstance(text, str) and len(text) <= 1000
                and all((ord(c) >= 32 and not 127 <= ord(c) <= 159
                         and not 0xD800 <= ord(c) <= 0xDFFF) or c == "\n" for c in text)):
            return ["type", "--clearmodifiers", "--delay", "0", "--", text]
    elif kind == "key" and set(payload) == {"kind", "key"}:
        key = payload["key"]
        if isinstance(key, str) and key in KEYS:
            return ["key", "--clearmodifiers", KEYS[key]]
    elif kind == "scroll" and set(payload) == {"kind", "deltaY"}:
        delta = payload["deltaY"]
        if type(delta) is int and -1000 <= delta <= 1000:
            if delta == 0:
                return None
            return ["click", "--clearmodifiers", "--repeat", str(min(10, (abs(delta) + 99) // 100)),
                    "--delay", "0", "5" if delta > 0 else "4"]
    raise InputRejected("Invalid input fields or values")


class DesktopInput:
    def __init__(self):
        self.lock = threading.Lock()

    def apply(self, payload, deadline_at):
        command = command_for(payload)
        if not self.lock.acquire(blocking=False):
            raise InputBusy("Input busy")
        try:
            # Recheck after validation/dispatch/lock acquisition, before any OS input.
            remaining = (deadline_at - time.time() * 1000) / 1000
            if remaining <= 0:
                raise InputExpired("Input expired before execution")
            if command is not None:
                subprocess.run(["/usr/bin/xdotool", *command], check=True, timeout=min(3, remaining),
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL)
        finally:
            self.lock.release()
