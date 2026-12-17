#!/usr/bin/env python3
"""Single-lease APKSim supervisor, authenticated ADB gate and PNG/input API."""
import base64
import concurrent.futures
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import socketserver
import struct
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa, utils

BACK = ("127.0.0.1", 5556)
FRONT_ADB = 5555
CONTROL = 8765
ADB_FRAME = struct.Struct("<6I")
AUTH = int.from_bytes(b"AUTH", "little")
CNXN = int.from_bytes(b"CNXN", "little")
PNG = b"\x89PNG\r\n\x1a\n"
INSTANCE = os.environ.get("APKSIM_INSTANCE", "rdf")
CLI = os.environ.get("APKSIM_CLI", "/opt/rdf/android")
KEY_CODE = re.compile(r"(?:[A-Z0-9_]{1,28}|(?:ALT|CTRL|SHIFT)\+[A-Z0-9_]{1,20})\Z")
FILE_LIMIT = 65536
MAX_FRAME = 24 * 1024 * 1024
MAX_CONTROL_CONNS = 12
INSTANCE_RX = re.compile(r"[a-zA-Z0-9_-]{1,48}\Z")

def read_limited(path):
    with open(path, "rb") as f:
        data = f.read(FILE_LIMIT + 1)
    if len(data) > FILE_LIMIT:
        raise ValueError("configuration exceeds size limit")
    return data

def adb_keys(data):
    keys = []
    for line in data.splitlines():
        if not line.strip():
            continue
        b = base64.b64decode(line.split()[0], validate=True)
        if len(b) != 524 or struct.unpack_from("<I", b)[0] != 64:
            raise ValueError("only standard 2048-bit ADB public keys are accepted")
        n = int.from_bytes(b[8:264], "little")
        e = int.from_bytes(b[-4:], "little")
        if n.bit_length() != 2048:
            raise ValueError("invalid ADB modulus")
        keys.append(rsa.RSAPublicNumbers(e, n).public_key())
    if not 1 <= len(keys) <= 16:
        raise ValueError("configure 1 to 16 authorized public keys")
    return tuple(keys)

def exact(sock, n):
    full = bytearray()
    while len(full) < n:
        x = sock.recv(n - len(full))
        if not x:
            raise EOFError()
        full.extend(x)
    return bytes(full)

def read_packet(sock):
    header = exact(sock, ADB_FRAME.size)
    cmd, arg0, arg1, length, checksum, magic = ADB_FRAME.unpack(header)
    if cmd ^ 0xffffffff != magic or length > 4096:
        raise ValueError("invalid ADB negotiation")
    data = exact(sock, length)
    if checksum not in (0, sum(data)):
        raise ValueError("invalid ADB checksum")
    return cmd, arg0, arg1, data, header + data

def packet(cmd, a, b, payload):
    return ADB_FRAME.pack(cmd, a, b, len(payload), sum(payload), cmd ^ 0xffffffff) + payload

def allowed_sig(keys, sig, nonce):
    for key in keys:
        try:
            key.verify(sig, nonce, padding.PKCS1v15(), utils.Prehashed(hashes.SHA1()))
            return True
        except InvalidSignature:
            pass
    return False

def authenticate(client, keys):
    client.settimeout(4)
    cmd, _, _, payload, raw = read_packet(client)
    if cmd != CNXN or not payload.startswith(b"host:"):
        raise ValueError("expected ADB host")
    deadline = time.monotonic() + 6
    for _ in range(16):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        client.settimeout(remaining)
        nonce = secrets.token_bytes(20)
        client.sendall(packet(AUTH, 1, 0, nonce))
        cmd, arg0, _, data, _ = read_packet(client)
        if cmd != AUTH or arg0 != 2 or len(data) != 256:
            break  # Never enroll a host's offered key.
        if allowed_sig(keys, data, nonce):
            return raw
    raise PermissionError("ADB key not authorized")

def stream(src, dst):
    try:
        while chunk := src.recv(65536):
            dst.sendall(chunk)
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass

class Limited:
    def process_request(self, request, addr):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, addr)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, addr):
        try:
            super().process_request_thread(request, addr)
        finally:
            self.slots.release()

class ADBServer(Limited, socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True

class ADBHandler(socketserver.BaseRequestHandler):
    def handle(self):
        client = self.request
        try:
            hello = authenticate(client, self.server.keys)
            with socket.create_connection(BACK, timeout=3) as backend:
                backend.sendall(hello)
                client.settimeout(None)
                backend.settimeout(None)
                with concurrent.futures.ThreadPoolExecutor(1) as pool:
                    reverse = pool.submit(stream, backend, client)
                    try:
                        stream(client, backend)
                    finally:
                        for sock in (client, backend):
                            try:
                                sock.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                    try:
                        reverse.result()
                    except OSError:
                        pass
        except (ValueError, EOFError, OSError):
            pass

class ControlServer(Limited, ThreadingHTTPServer):
    daemon_threads = True

def within(v, low, high):
    if type(v) is not int or not low <= v <= high:
        raise ValueError("invalid numeric argument")
    return str(v)

def input_args(value):
    if not isinstance(value, dict):
        raise ValueError("object required")
    op = value.get("op")
    if op in ("tap", "swipe"):
        keys = ("x", "y") if op == "tap" else ("x1", "y1", "x2", "y2")
        if set(value) != {"op", *keys} and not (op == "swipe" and set(value) == {"op", *keys, "ms"}):
            raise ValueError("invalid pointer parameters")
        args = [within(value[k], 0, 16383) for k in keys]
        if op == "swipe":
            args.append(within(value.get("ms", 250), 50, 2000))
        return [op, *args]
    if op == "key" and set(value) == {"op", "key"} and isinstance(value["key"], str) and KEY_CODE.fullmatch(value["key"]):
        return ["key", value["key"]]
    if op == "text" and set(value) == {"op", "text"} and isinstance(value["text"], str):
        s = value["text"]
        if 1 <= len(s) <= 256 and not s.startswith("-") and s.isprintable():
            return ["text", s]
    raise ValueError("unsupported operation")

def apksim(*args):
    return [CLI, "--no-metrics", "apksim", "--", *args]

class ControlHandler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(6)
        super().setup()

    def log_message(self, *_):
        pass

    def answer(self, status, data=b"", mime="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if data:
            self.wfile.write(data)

    def authorized(self):
        authorization = self.headers.get("Authorization", "").encode("latin1")
        if not hmac.compare_digest(authorization, b"Bearer " + self.server.token):
            self.answer(401)
            return False
        return True

    def invoke(self, args):
        if not self.server.command_slot.acquire(blocking=False):
            self.answer(429)
            return None
        try:
            return subprocess.run(apksim(*args), capture_output=True, timeout=5, check=False)
        except (subprocess.TimeoutExpired, OSError):
            self.answer(503)
            return None
        finally:
            self.server.command_slot.release()

    def do_GET(self):
        if self.path == "/":
            self.answer(200, Path(__file__).with_name("viewer.html").read_bytes(), "text/html; charset=utf-8")
            return
        if not self.authorized():
            return
        if self.path == "/v1/health":
            try:
                with socket.create_connection(BACK, timeout=.5):
                    pass
            except OSError:
                self.answer(503, b'{"ok":false,"engine":"apksim"}')
                return
            self.answer(200, b'{"ok":true,"engine":"apksim"}')
        elif self.path == "/v1/frame.png":
            result = self.invoke(("screenshot", "--instance", INSTANCE, "-"))
            if result is None:
                return
            data = result.stdout
            if result.returncode or not data.startswith(PNG) or len(data) > MAX_FRAME:
                self.answer(409, b'{"error":"frame unavailable; start an app first"}')
            else:
                self.answer(200, data, "image/png")
        else:
            self.answer(404)

    def do_POST(self):
        if not self.authorized():
            return
        if self.path != "/v1/input":
            self.answer(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 1 <= size <= 4096 or self.headers.get_content_type() != "application/json":
                raise ValueError("invalid body")
            args = input_args(json.loads(self.rfile.read(size)))
        except (TypeError, ValueError, UnicodeError):
            self.answer(400)
            return
        result = self.invoke(("input", "--instance", INSTANCE, *args))
        if result is not None:
            self.answer(204 if result.returncode == 0 else 409)

def main():
    if not INSTANCE_RX.fullmatch(INSTANCE):
        raise SystemExit("invalid APKSIM_INSTANCE")
    mode = os.environ.get("RDF_APKSIM_MODE", "gate")
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    if mode == "runtime":
        os.execv(CLI, apksim("adbd", "--port", str(BACK[1]), "--headless", "--instance", INSTANCE, "--no-register"))
    if mode not in ("gate", "trusted-smoke"):
        raise SystemExit("invalid mode")
    key_path = os.environ.get("RDF_ADB_AUTHORIZED_KEYS_FILE", "/run/secrets/adb_authorized_keys")
    content = os.environ.get("ADBKEY_PUB", "").encode() if "ADBKEY_PUB" in os.environ else read_limited(key_path)
    if len(content) > FILE_LIMIT:
        raise SystemExit("too many ADB key bytes")
    keys = adb_keys(content)
    token = read_limited(os.environ.get("RDF_CONTROL_TOKEN_FILE", "/run/secrets/rdf_control_token")).strip()
    if not re.fullmatch(rb"[A-Za-z0-9_.~-]{32,128}", token):
        raise SystemExit("control token must be 32–128 URL-safe ASCII characters")
    child = None
    if mode == "trusted-smoke":
        child = subprocess.Popen(apksim("adbd", "--port", str(BACK[1]), "--headless", "--instance", INSTANCE, "--no-register"), start_new_session=True)
    servers = []
    try:
        for _ in range(100):
            if (child is not None and child.poll() is not None) or stop.is_set():
                raise SystemExit("APKSim exited during startup")
            try:
                with socket.create_connection(BACK, timeout=.2):
                    break
            except OSError:
                time.sleep(.15)
        else:
            raise SystemExit("APKSim adbd did not start")
        adb = ADBServer(("0.0.0.0", FRONT_ADB), ADBHandler)
        servers.append(adb)
        adb.keys = keys
        adb.slots = threading.BoundedSemaphore(20)
        control = ControlServer(("0.0.0.0", CONTROL), ControlHandler)
        servers.append(control)
        control.token = token
        control.slots = threading.BoundedSemaphore(MAX_CONTROL_CONNS)
        control.command_slot = threading.BoundedSemaphore(1)
        for instance in servers:
            threading.Thread(target=instance.serve_forever, daemon=True).start()
        print("APKSim ready: authenticated ADB 5555; token-protected PNG/input 8765", flush=True)
        while (child is None or child.poll() is None) and not stop.wait(.25):
            pass
        if not stop.is_set():
            raise SystemExit((child.returncode if child is not None else 0) or 1)
    finally:
        for server in servers:
            server.server_close()
        if child is not None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()

if __name__ == "__main__":
    main()
