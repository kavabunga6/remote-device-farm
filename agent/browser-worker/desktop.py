"""Loopback-authority desktop HTTP service; isolated worker networking is required."""

import json
import re
import signal
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from input import DesktopInput, InputBusy, InputExpired, InputRejected
from video import CAPTURE, Video
from devtools import DevTools


MAX_BODY = 16384
MAX_DEADLINE_AT = 9007199254740991
LOOPBACK_AUTHORITY = re.compile(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?")


def display_ready():
    try:
        return subprocess.run(
            ["/usr/bin/xdpyinfo", "-display", ":99"], timeout=2,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, check=False,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


class DesktopServer(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    request_queue_size = 8

    def __init__(self, address=("0.0.0.0", 9000)):
        self.video = Video()
        self.desktop_input = DesktopInput()
        self.devtools = DevTools()
        self.slots = threading.BoundedSemaphore(16)
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        pass  # Never log page contents, input, or request paths.

    def server_close(self):
        try:
            self.devtools.shutdown()
            self.video.shutdown()
        finally:
            super().server_close()


class Handler(BaseHTTPRequestHandler):
    server_version = "Desktop/1"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, format, *args):
        pass

    def reply(self, status, body):
        data = json.dumps(body, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def privileged_request_allowed(self):
        authorities = self.headers.get_all("Host", [])
        if len(authorities) != 1:
            return False
        authority = LOOPBACK_AUTHORITY.fullmatch(authorities[0])
        if authority is None or (authority.group(1) is not None and int(authority.group(1)) > 65535):
            return False
        return (self.headers.get_all("Origin") is None
                and not any(name.lower().startswith("sec-fetch-") for name in self.headers))

    def do_GET(self):
        if self.path == "/health":
            ready = not self.server.video.stopped and display_ready()
            self.reply(200 if ready else 503, {"status": "ready", "features": ["devtools"]} if ready else {"status": "unavailable"})
        elif self.path == "/video":
            self.serve_video()
        elif self.path.startswith("/devtools/"):
            self.server.devtools.serve(self)
        else:
            self.reply(404, {"error": "Not found"})

    def serve_video(self):
        if not self.privileged_request_allowed():
            self.reply(403, {"error": "Request rejected"})
            return
        try:
            process = self.server.video.begin()
        except OSError:
            self.reply(503, {"error": "Encoder unavailable"})
            return
        if process is None:
            self.reply(409, {"error": "Video busy or stopping"})
            return
        try:
            self.send_response(200)
            self.send_header("Content-Type", "video/h264")
            self.send_header("X-RDF-Video-Width", str(CAPTURE["width"]))
            self.send_header("X-RDF-Video-Height", str(CAPTURE["height"]))
            self.send_header("X-RDF-Video-Frame-Rate", str(CAPTURE["fps"]))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.flush()
            self.server.video.stream(process, self.connection)
        except (OSError, ValueError):
            pass
        finally:
            self.close_connection = True
            self.server.video.finish(process)

    def do_POST(self):
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1:
            self.reply(400, {"error": "One Content-Length required; no Transfer-Encoding"})
            return
        if not lengths[0].isascii() or not lengths[0].isdigit():
            self.reply(400, {"error": "Invalid Content-Length"})
            return
        if len(lengths[0]) > 6 or int(lengths[0]) > MAX_BODY:
            self.reply(413, {"error": "Input too large"})
            return
        now = time.time() * 1000
        # Consume only safely framed, bounded bodies before a graceful rejection.
        # Capture the deadline ceiling first so reading cannot extend the budget.
        try:
            length = int(lengths[0])
            data = self.rfile.read(length)
        except socket.timeout:
            self.reply(408, {"error": "Input body timed out"})
            return
        if len(data) != length:
            self.reply(400, {"error": "Truncated body"})
            return
        if self.path != "/input":
            self.reply(404, {"error": "Not found"})
            return
        if not self.privileged_request_allowed():
            self.reply(403, {"error": "Request rejected"})
            return
        if self.headers.get_content_type() != "application/json":
            self.reply(415, {"error": "Expected application/json"})
            return
        deadlines = self.headers.get_all("X-RDF-Deadline-At", [])
        if (len(deadlines) != 1 or not 1 <= len(deadlines[0]) <= 16
                or not deadlines[0].isascii() or not deadlines[0].isdigit()
                or not 0 < int(deadlines[0]) <= MAX_DEADLINE_AT):
            self.reply(400, {"error": "Invalid input deadline", "code": "input_rejected"})
            return
        deadline_at = min(int(deadlines[0]), now + 5000)
        if deadline_at <= now:
            self.reply(408, {"error": "Input expired", "code": "input_expired"})
            return
        try:
            payload = json.loads(data.decode("utf-8"))
        except (ValueError, UnicodeError, RecursionError):
            self.reply(400, {"error": "Invalid input", "code": "input_rejected"})
            return
        try:
            self.server.desktop_input.apply(payload, deadline_at)
        except InputRejected:
            self.reply(400, {"error": "Invalid input", "code": "input_rejected"})
        except InputExpired:
            self.reply(408, {"error": "Input expired", "code": "input_expired"})
        except InputBusy:
            self.reply(409, {"error": "Input busy", "code": "input_busy"})
        except subprocess.TimeoutExpired:
            self.reply(408, {"error": "Input outcome unknown", "code": "input_outcome_unknown"})
        except (OSError, subprocess.SubprocessError, ValueError):
            self.reply(503, {"error": "Input outcome unknown", "code": "input_outcome_unknown"})
        else:
            self.reply(200, {"ok": True})


def main():
    server = DesktopServer()
    stopping = threading.Event()

    def stop(signum, frame):
        if not stopping.is_set():
            stopping.set()
            threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
