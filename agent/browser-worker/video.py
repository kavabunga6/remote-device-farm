"""One owned, ephemeral Annex B encoder with bounded IO and teardown."""

import os
import selectors
import signal
import subprocess
import sys
import threading
import time


def capture_settings(env=None):
    """Operator-only bounded settings; never accept encoder arguments from HTTP."""
    env = os.environ if env is None else env
    size = env.get("RDF_BROWSER_DESKTOP_SIZE", "1920x1080")
    if size not in ("1280x720", "1600x900", "1920x1080"):
        raise ValueError("Invalid desktop size")
    def number(name, default, low, high):
        value = env.get(name, str(default))
        if not isinstance(value, str) or not value.isascii() or not value.isdigit() or not low <= int(value) <= high:
            raise ValueError("Invalid capture setting")
        return int(value)
    width, height = map(int, size.split("x"))
    return {"width": width, "height": height,
            "fps": number("RDF_BROWSER_VIDEO_FPS", 60, 15, 60),
            "crf": number("RDF_BROWSER_VIDEO_CRF", 18, 18, 26),
            "bitrate": number("RDF_BROWSER_VIDEO_MAX_BITRATE", 12000000, 2000000, 16000000)}


def encoder_command(settings):
    fps = settings["fps"]
    gop = max(1, fps // 2)
    return [
        "/usr/bin/ffmpeg", "-nostdin", "-f", "x11grab", "-video_size", f'{settings["width"]}x{settings["height"]}',
        "-framerate", str(fps), "-i", ":99.0", "-an", "-c:v", "libx264",
        "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline",
        "-threads", "2", "-filter_threads", "1", "-crf", str(settings["crf"]),
        "-maxrate", str(settings["bitrate"]), "-bufsize", str(settings["bitrate"] // 2),
        "-pix_fmt", "yuv420p", "-bf", "0", "-g", str(gop), "-keyint_min", str(gop),
        "-x264-params", "repeat-headers=1:aud=1:scenecut=0", "-f", "h264", "pipe:1",
    ]


CAPTURE = capture_settings()
FFMPEG = encoder_command(CAPTURE)


class Video:
    def __init__(self):
        self.lock = threading.Lock()
        self.process = None
        self.busy = False
        self.stopped = False

    def begin(self):
        with self.lock:
            if self.busy or self.stopped:
                return None
            process = subprocess.Popen(
                FFMPEG, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, bufsize=0, start_new_session=True,
            )
            self.process = process
            self.busy = True
            return process

    def stream(self, process, connection):
        with selectors.DefaultSelector() as selector:
            os.set_blocking(process.stdout.fileno(), False)
            selector.register(process.stdout, selectors.EVENT_READ)
            last_data = time.monotonic()
            while not self.stopped:
                if time.monotonic() - last_data >= 5:
                    return
                if not selector.select(0.25):
                    continue
                try:
                    data = os.read(process.stdout.fileno(), 65536)
                except BlockingIOError:
                    continue
                if not data:
                    return
                connection.sendall(data)
                last_data = time.monotonic()

    @staticmethod
    def _signal(process, sig):
        try:
            os.killpg(process.pid, sig)
        except ProcessLookupError:
            pass

    def _stop(self):
        process = self.process
        if process is None:
            return
        try:
            self._signal(process, signal.SIGTERM)
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self._signal(process, signal.SIGKILL)
                process.wait(timeout=1)
            # The leader may have exited before other members of its owned group.
            self._signal(process, signal.SIGKILL)
        except BaseException:
            self.stopped = True
            raise
        finally:
            process.stdout.close()
        self.process = None

    def finish(self, process):
        with self.lock:
            if self.process is process:
                self._stop()
            self.busy = False

    def shutdown(self):
        with self.lock:
            self.stopped = True
            self._stop()


if __name__ == "__main__":
    if sys.argv[1:] != ["--desktop-size"]:
        raise SystemExit(64)
    print(f'{CAPTURE["width"]}x{CAPTURE["height"]}')
