"""Local synthetic CDP endpoint; no Chromium, display or OS input is started."""
import base64
import hashlib
import http.client
import io
import json
import socket
import struct
import threading
import unittest
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from desktop import DesktopServer
from devtools import DevTools, FrameGuard, MAX_MESSAGE, Rejected, debugger_port
from unittest.mock import patch


def frame(payload, masked=False, opcode=1, final=True):
    length = len(payload)
    header = bytes([(128 if final else 0) | opcode, (128 if masked else 0) | (length if length < 126 else 126 if length < 65536 else 127)])
    header += struct.pack("!H" if length < 65536 else "!Q", length) if length >= 126 else b""
    if masked:
        mask = b"mask"
        return header + mask + bytes(value ^ mask[index % 4] for index, value in enumerate(payload))
    return header + payload


class Chrome(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.calls.append(self.path)
        if self.path == "/json/list":
            data = json.dumps(self.server.pages).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
        elif self.path == "/devtools/page/page-1":
            self.server.origin = self.headers.get("Origin")
            key = self.headers["Sec-WebSocket-Key"]
            accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            self.send_response(101); self.send_header("Upgrade", "websocket"); self.send_header("Connection", "Upgrade"); self.send_header("Sec-WebSocket-Accept", accept); self.end_headers(); self.wfile.flush()
            try:
                self.connection.settimeout(3)
                first, second = self.rfile.read(2)
                size = second & 127
                if size == 126: size = struct.unpack("!H", self.rfile.read(2))[0]
                mask = self.rfile.read(4); payload = self.rfile.read(size)
                self.server.command = bytes(value ^ mask[index % 4] for index, value in enumerate(payload))
                self.wfile.write(frame(b'{"id":1,"result":{"ok":true}}')); self.wfile.flush()
            except (OSError, ValueError):
                pass
        else:
            self.send_error(404)


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.chrome = ThreadingHTTPServer(("127.0.0.1", 0), Chrome); self.chrome.daemon_threads = True
        self.chrome.calls = []
        self.chrome.pages = [{"id": "page-1", "type": "page", "title": "Synthetic tab", "webSocketDebuggerUrl":
                              "ws://127.0.0.1:" + str(self.chrome.server_port) + "/devtools/page/page-1"}]
        self.worker = DesktopServer(("127.0.0.1", 0))
        self.threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in (self.chrome, self.worker)]
        for thread in self.threads: thread.start()
        self.addCleanup(self.close)

    def close(self):
        for server in (self.worker, self.chrome): server.shutdown(); server.server_close()
        for thread in self.threads: thread.join(timeout=3)

    def request(self, path, headers=None):
        client = http.client.HTTPConnection("127.0.0.1", self.worker.server_port, timeout=4)
        try:
            client.request("GET", path, headers={"Host": "localhost:9000", "X-RDF-Debugger-Port": str(self.chrome.server_port), **(headers or {})})
            response = client.getresponse()
            return response.status, json.loads(response.read())
        finally:
            client.close()

    def test_targets_are_page_only_without_addresses_or_urls(self):
        self.chrome.pages += [{"id": "browser-1", "type": "browser", "title": "Hidden", "webSocketDebuggerUrl": "ws://secret"}]
        self.assertEqual(self.request("/devtools/targets"), (200, {"targets": [{"id": "page-1", "type": "page", "title": "Synthetic tab"}]}))
        self.chrome.pages[0]["title"] = "one\n" + "😀" * 520
        self.assertEqual(self.request("/devtools/targets")[1]["targets"][0]["title"], "one " + "😀" * 508)
        self.chrome.pages[0]["webSocketDebuggerUrl"] = "ws://foreign.example:9222/devtools/page/page-1"
        self.assertEqual(self.request("/devtools/targets")[0], 503)

    def test_browser_origins_fetch_metadata_and_foreign_host_never_reach_debugger(self):
        for headers in ({"Origin": "https://foreign.example"}, {"Origin": "null"}, {"Origin": ""},
                        {"Sec-Fetch-Site": "same-origin"}, {"Host": "foreign.example"}):
            self.assertEqual(self.request("/devtools/targets", headers)[0], 403)
        self.assertEqual(self.chrome.calls, [])
        self.assertEqual(self.request("/devtools/page/browser-1")[0], 503)

    def test_native_websocket_handshake_and_masked_cdp_frame_round_trip(self):
        connection = socket.create_connection(("127.0.0.1", self.worker.server_port), timeout=4)
        self.addCleanup(connection.close)
        key = base64.b64encode(b"0123456789abcdef").decode()
        request = ("GET /devtools/page/page-1 HTTP/1.1\r\nHost: localhost:9000\r\nX-RDF-Debugger-Port: " + str(self.chrome.server_port)
                   + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key + "\r\n\r\n")
        connection.sendall(request.encode()); header = bytearray()
        while not header.endswith(b"\r\n\r\n"):
            value = connection.recv(1); self.assertTrue(value); header.extend(value)
        self.assertTrue(header.startswith(b"HTTP/1.1 101"))
        command = b'{"id":1,"method":"Runtime.enable"}'
        connection.sendall(frame(command, masked=True))
        stream = connection.makefile("rb"); self.addCleanup(stream.close)
        first, length = stream.read(2)
        self.assertEqual(first, 129)
        self.assertEqual(json.loads(stream.read(length)), {"id": 1, "result": {"ok": True}})
        self.assertEqual(self.chrome.command, command); self.assertIsNone(self.chrome.origin)


class FrameTests(unittest.TestCase):
    def test_chrome_eof_drains_partial_response_and_discards_pending_commands(self):
        response = frame(b"ok")
        class Peer:
            def __init__(self, chunks): self.chunks = list(chunks); self.sent = bytearray()
            def setblocking(self, _): pass
            def recv(self, _): return self.chunks.pop(0)
            def send(self, data):
                if not data: return 0
                self.sent.extend(data[:1]); return 1
        downstream = Peer([frame(b'{}', masked=True)])
        upstream = Peer([response, b""])
        calls = 0
        def network(_readers, _writers, _errors, _timeout):
            nonlocal calls
            calls += 1
            if calls == 1: return [downstream, upstream], [], []
            if calls == 2: return [upstream], [downstream, upstream], []
            return [], [downstream], []
        with patch("devtools.select.select", network): DevTools().relay(downstream, upstream)
        self.assertEqual(bytes(downstream.sent), response)
        self.assertEqual(bytes(upstream.sent), b"")

    def test_agent_eof_discards_buffered_commands_under_upstream_backpressure(self):
        agent, downstream = socket.socketpair()
        upstream, chrome = socket.socketpair()
        bridge = DevTools(); observed = threading.Event(); errors = []
        thread = None
        try:
            # Real socket IO with deterministic write backpressure; Windows TCP
            # loopback buffers otherwise grow independently of SO_SNDBUF.
            class PausedWriter:
                def __init__(self, connection): self.connection = connection
                def fileno(self): return self.connection.fileno()
                def setblocking(self, value): self.connection.setblocking(value)
                def recv(self, size): return self.connection.recv(size)
                def send(self, data): raise BlockingIOError()
                def close(self): self.connection.close()
            upstream = PausedWriter(upstream)
            original = FrameGuard.feed
            def captured(guard, data):
                original(guard, data)
                if guard.masked:
                    observed.set()
            def run():
                try:
                    bridge.relay(downstream, upstream)
                except OSError as error:
                    errors.append(type(error).__name__)
            with patch.object(FrameGuard, "feed", captured):
                thread = threading.Thread(target=run, daemon=True); thread.start()
                agent.sendall(frame(b'{"id":1,"method":"Runtime.enable"}', masked=True))
                self.assertTrue(observed.wait(2), "the worker must have buffered the command")
                agent.shutdown(socket.SHUT_WR)
                thread.join(timeout=0.5)
                self.assertFalse(thread.is_alive(), "agent EOF must not wait to flush pending commands")
            self.assertEqual(errors, [])
        finally:
            bridge.stopped.set()
            for connection in (agent, downstream, upstream, chrome):
                connection.close()
            if thread:
                thread.join(timeout=2)

    def test_only_canonical_private_ports(self):
        for value in ("", "0", "9000", "4444", "65536", "00123", "123,124", "foreign:9222"):
            headers = Message(); headers["X-RDF-Debugger-Port"] = value
            with self.assertRaises(Rejected): debugger_port(headers)
        headers = Message(); headers["X-RDF-Debugger-Port"] = "49153"; headers["X-RDF-Debugger-Port"] = "49154"
        with self.assertRaises(Rejected): debugger_port(headers)

    def test_incremental_masking_opcode_and_fragment_limits(self):
        guard = FrameGuard(True)
        for value in frame(b"text", masked=True): guard.feed(bytes([value]))
        for raw in (frame(b"x", masked=False), frame(b"x", masked=True, opcode=2), frame(b"x", masked=True, opcode=0),
                    b"\xc1\x80mask", b"\x81\xff" + struct.pack("!Q", MAX_MESSAGE + 1) + b"mask"):
            with self.assertRaises(Rejected): FrameGuard(True).feed(raw)
        guard = FrameGuard(False)
        guard.feed(frame(b"a" * (MAX_MESSAGE // 2), final=False))
        with self.assertRaises(Rejected): guard.feed(bytes([128, 127]) + struct.pack("!Q", MAX_MESSAGE // 2 + 1))


if __name__ == "__main__": unittest.main()
