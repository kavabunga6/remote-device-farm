"""Private native-agent bridge to page targets inside this disposable worker only."""
import base64
import hashlib
import http.client
import json
import re
import select
import socket
import struct
import threading
import time
from urllib.parse import urlsplit

MAX_MESSAGE = 8 * 1024 * 1024
MAX_QUEUE = 16 * 1024 * 1024
TARGET = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}")


class Rejected(Exception):
    pass


def debugger_port(headers):
    values = headers.get_all("X-RDF-Debugger-Port", [])
    if len(values) != 1 or not re.fullmatch(r"[1-9][0-9]{0,4}", values[0]):
        raise Rejected()
    port = int(values[0])
    if port > 65535 or port in (4444, 9000):
        raise Rejected()
    return port


def targets(port):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    timer = None
    try:
        client.connect()
        connection = client.sock
        def expired():
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        timer = threading.Timer(3, expired); timer.daemon = True; timer.start()
        client.request("GET", "/json/list", headers={"Host": "127.0.0.1:" + str(port), "Connection": "close"})
        response = client.getresponse()
        raw = response.read(1024 * 1024 + 1)
        if response.status != 200 or len(raw) > 1024 * 1024 or response.getheader("Content-Type", "").split(";")[0] != "application/json":
            raise Rejected()
        values = json.loads(raw.decode("utf-8"))
        if not isinstance(values, list) or len(values) > 256:
            raise Rejected()
        pages = []
        for value in values:
            if not isinstance(value, dict) or value.get("type") != "page":
                continue
            identifier = value.get("id")
            if not isinstance(identifier, str) or not TARGET.fullmatch(identifier) or ".." in identifier:
                raise Rejected()
            address = urlsplit(value.get("webSocketDebuggerUrl", ""))
            if (address.scheme != "ws" or address.hostname not in ("127.0.0.1", "localhost") or address.port != port
                    or address.username is not None or address.password is not None or address.query or address.fragment
                    or address.path != "/devtools/page/" + identifier):
                raise Rejected()
            title = value.get("title", "")
            if not isinstance(title, str):
                raise Rejected()
            pages.append({"id": identifier, "type": "page", "title": re.sub(r"[\x00-\x1f\x7f]", " ", title)[:512]})
        if len(pages) > 64 or len({value["id"] for value in pages}) != len(pages):
            raise Rejected()
        return pages
    finally:
        if timer is not None:
            timer.cancel()
        client.close()


class FrameGuard:
    """Check RFC6455 framing/message limits without retaining or decoding CDP payloads."""
    def __init__(self, masked):
        self.masked = masked
        self.header = bytearray()
        self.remaining = 0
        self.fragmented = False
        self.message_size = 0

    def feed(self, data):
        offset = 0
        while offset < len(data):
            if self.remaining:
                count = min(self.remaining, len(data) - offset)
                self.remaining -= count
                offset += count
                continue
            self.header.append(data[offset]); offset += 1
            if len(self.header) < 2:
                continue
            first, second = self.header[:2]
            size = second & 127
            extra = 2 if size == 126 else 8 if size == 127 else 0
            needed = 2 + extra + (4 if second & 128 else 0)
            if len(self.header) < needed:
                continue
            length = struct.unpack("!H" if extra == 2 else "!Q", self.header[2:2 + extra])[0] if extra else size
            opcode, final = first & 15, bool(first & 128)
            if first & 112 or bool(second & 128) != self.masked or opcode not in (0, 1, 8, 9, 10):
                raise Rejected()
            if extra == 2 and length < 126 or extra == 8 and length < 65536:
                raise Rejected()
            if opcode >= 8:
                if not final or length > 125:
                    raise Rejected()
            else:
                if (opcode == 0) != self.fragmented:
                    raise Rejected()
                self.message_size = self.message_size + length if opcode == 0 else length
                if self.message_size > MAX_MESSAGE:
                    raise Rejected()
                self.fragmented = not final
                if final:
                    self.message_size = 0
            self.remaining = length
            self.header.clear()


class DevTools:
    def __init__(self):
        self.slot = threading.BoundedSemaphore(1)
        self.lock = threading.Lock()
        self.sockets = set()
        self.stopped = threading.Event()

    def shutdown(self):
        self.stopped.set()
        with self.lock:
            for connection in tuple(self.sockets):
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def serve(self, handler):
        if not handler.privileged_request_allowed():
            handler.reply(403, {"error": "Request rejected"})
            return
        upgraded = False
        upstream = None
        acquired = False
        try:
            if self.stopped.is_set():
                raise Rejected()
            port = debugger_port(handler.headers)
            if handler.path == "/devtools/targets":
                handler.reply(200, {"targets": targets(port)})
                return
            match = re.fullmatch(r"/devtools/page/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,255})", handler.path)
            if not match or ".." in match[1] or not self.slot.acquire(blocking=False):
                raise Rejected()
            acquired = True
            if not any(value["id"] == match[1] for value in targets(port)):
                raise Rejected()
            for name in ("Sec-WebSocket-Key", "Sec-WebSocket-Version", "Upgrade", "Connection"):
                if len(handler.headers.get_all(name, [])) != 1:
                    raise Rejected()
            key = handler.headers["Sec-WebSocket-Key"]
            if (handler.headers["Upgrade"].lower() != "websocket" or handler.headers["Connection"].lower().strip() != "upgrade"
                    or handler.headers["Sec-WebSocket-Version"] != "13" or handler.headers.get_all("Sec-WebSocket-Extensions")
                    or handler.headers.get_all("Sec-WebSocket-Protocol") or handler.headers.get_all("Transfer-Encoding")
                    or handler.headers.get_all("Content-Length") or len(base64.b64decode(key, validate=True)) != 16):
                raise Rejected()
            upstream = socket.create_connection(("127.0.0.1", port), timeout=3)
            request = ("GET /devtools/page/" + match[1] + " HTTP/1.1\r\nHost: 127.0.0.1:" + str(port)
                       + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key + "\r\n\r\n")
            upstream.sendall(request.encode("ascii"))
            header = bytearray()
            deadline = time.monotonic() + 3
            while not header.endswith(b"\r\n\r\n"):
                if time.monotonic() >= deadline:
                    raise Rejected()
                upstream.settimeout(max(0.001, deadline - time.monotonic()))
                part = upstream.recv(1)
                if not part or len(header) >= 16384:
                    raise Rejected()
                header.extend(part)
            lines = header.decode("ascii").split("\r\n")
            if not re.fullmatch(r"HTTP/1\.[01] 101(?: .*)?", lines[0]):
                raise Rejected()
            values = {}
            for line in lines[1:-2]:
                name, value = line.split(":", 1)
                name = name.lower()
                if name in values:
                    raise Rejected()
                values[name] = value.strip()
            accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()).decode("ascii")
            if (values.get("sec-websocket-accept") != accept or values.get("upgrade", "").lower() != "websocket"
                    or values.get("connection", "").lower() != "upgrade" or "sec-websocket-extensions" in values):
                raise Rejected()
            handler.wfile.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n").encode("ascii"))
            handler.wfile.flush(); upgraded = True
            downstream = handler.connection
            with self.lock:
                self.sockets.update((upstream, downstream))
            self.relay(downstream, upstream)
        except (Rejected, OSError, http.client.HTTPException, ValueError, UnicodeError, KeyError, TypeError, RecursionError):
            if not upgraded:
                handler.reply(503, {"error": "DevTools unavailable"})
        finally:
            handler.close_connection = True
            with self.lock:
                self.sockets.discard(upstream); self.sockets.discard(handler.connection)
            if upstream is not None:
                upstream.close()
            if acquired:
                self.slot.release()

    def relay(self, downstream, upstream):
        peers = {downstream: upstream, upstream: downstream}
        queues = {downstream: bytearray(), upstream: bytearray()}
        guards = {downstream: FrameGuard(True), upstream: FrameGuard(False)}
        for connection in peers:
            connection.setblocking(False)
        eof_at = None
        while not self.stopped.is_set():
            if eof_at is not None and (not any(queues.values()) or time.monotonic() - eof_at >= 5):
                return
            readers, writers, _ = select.select(list(peers) if eof_at is None else [], [key for key, value in queues.items() if value], [], 1)
            for connection in readers:
                try:
                    chunk = connection.recv(65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    # Revocation/agent disconnect must discard buffered commands,
                    # rather than delivering them after the control channel closed.
                    if connection is downstream:
                        return
                    queues[upstream].clear()
                    eof_at = time.monotonic()
                    continue
                guards[connection].feed(chunk)
                queues[peers[connection]].extend(chunk)
                if sum(len(value) for value in queues.values()) > MAX_QUEUE:
                    raise Rejected()
            for connection in writers:
                if not queues[connection]:
                    continue
                try:
                    sent = connection.send(queues[connection])
                except BlockingIOError:
                    continue
                if sent <= 0:
                    return
                del queues[connection][:sent]
