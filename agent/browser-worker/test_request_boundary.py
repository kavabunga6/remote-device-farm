"""Request-boundary regressions; encoder and desktop input are always mocked."""
import http.client
import io
import json
import threading
import unittest
from email.message import Message
from types import SimpleNamespace
from unittest.mock import Mock, patch

from desktop import DesktopServer, Handler


BODY = b'{"kind":"key","key":"Enter"}'


class BoundaryTests(unittest.TestCase):
    def handler(self, path, headers):
        value = object.__new__(Handler)
        value.path = path
        value.headers = Message()
        for name, content in headers:
            value.headers[name] = content
        value.headers["Content-Type"] = "application/json"
        value.headers["Content-Length"] = str(len(BODY))
        value.headers["X-RDF-Deadline-At"] = "1005000"
        value.rfile = io.BytesIO(BODY)
        value.server = SimpleNamespace(video=Mock(stopped=False), desktop_input=Mock())
        value.server.video.begin.return_value = None
        value.reply = Mock()
        return value

    def dispatch(self, path, headers):
        value = self.handler(path, headers)
        with patch("desktop.time.time", return_value=1000):
            value.do_GET() if path == "/video" else value.do_POST()
        return value

    def assert_rejected(self, headers):
        for path in ("/video", "/input"):
            with self.subTest(path=path, headers=headers):
                value = self.dispatch(path, headers)
                value.reply.assert_called_once_with(403, {"error": "Request rejected"})
                value.server.video.begin.assert_not_called()
                value.server.desktop_input.apply.assert_not_called()

    def test_native_callers_accept_only_canonical_loopback_authorities_and_valid_ports(self):
        for authority in ("localhost", "127.0.0.1", "[::1]", "localhost:9000",
                          "127.0.0.1:49153", "[::1]:65535", "localhost:1"):
            for path in ("/video", "/input"):
                with self.subTest(path=path, authority=authority):
                    value = self.dispatch(path, [("Host", authority)])
                    if path == "/video":
                        value.server.video.begin.assert_called_once_with()
                        self.assertEqual(value.reply.call_args.args[0], 409)
                    else:
                        value.reply.assert_called_once_with(200, {"ok": True})
                        value.server.desktop_input.apply.assert_called_once_with(json.loads(BODY), 1005000)

    def test_missing_duplicate_foreign_and_malformed_host_never_dispatch(self):
        self.assert_rejected([])
        for authority in ("", "foreign.example", "localhost.example", "127.0.0.2", "127.1",
                          "127.000.000.001", "::1", "[::ffff:127.0.0.1]", "LOCALHOST", "localhost.",
                          "localhost:0", "localhost:65536", "localhost:0001", "localhost:+1", "localhost:-1",
                          "localhost:", "localhost:1x", "localhost:1,127.0.0.1:1", "user@localhost:9000",
                          "http://localhost:9000", "localhost:9000 ", " localhost:9000"):
            self.assert_rejected([("Host", authority)])
        for other in ("localhost:9000", "foreign.example"):
            self.assert_rejected([("Host", "localhost:9000"), ("hOsT", other)])

    def test_any_origin_or_fetch_metadata_never_starts_input_or_encoder(self):
        for origin in ("https://foreign.example", "null", "", "http://localhost:9000"):
            self.assert_rejected([("Host", "localhost:9000"), ("oRiGiN", origin)])
        for name, content in (("Sec-Fetch-Site", "same-origin"), ("Sec-Fetch-Mode", "navigate"),
                              ("Sec-Fetch-Dest", "video"), ("Sec-Fetch-User", "?1"),
                              ("sEc-FeTcH-Unknown", "")):
            self.assert_rejected([("Host", "localhost:9000"), (name, content)])

    def test_health_remains_available_to_readiness_probes(self):
        value = self.handler("/health", [("Host", "fixture.example"), ("Origin", "null"), ("Sec-Fetch-Mode", "cors")])
        with patch("desktop.display_ready", return_value=True):
            value.do_GET()
        value.reply.assert_called_once_with(200, {"status": "ready", "features": ["devtools"]})
        value.server.video.begin.assert_not_called()
        value.server.desktop_input.apply.assert_not_called()


class BoundaryHTTPTests(unittest.TestCase):
    def test_real_http_rejects_browser_headers_and_preserves_native_and_health_requests(self):
        server = DesktopServer(("127.0.0.1", 0))
        server.video = Mock(stopped=False)
        server.video.begin.return_value = None
        server.desktop_input = Mock()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            def request(path, headers):
                connection = http.client.HTTPConnection(*server.server_address, timeout=3)
                try:
                    connection.putrequest("POST" if path == "/input" else "GET", path, skip_host=True)
                    for name, content in headers:
                        connection.putheader(name, content)
                    if path == "/input":
                        connection.putheader("Content-Type", "application/json")
                        connection.putheader("Content-Length", str(len(BODY)))
                        connection.putheader("X-RDF-Deadline-At", "1005000")
                    connection.endheaders(BODY if path == "/input" else None)
                    response = connection.getresponse()
                    return response.status, response.read(2048)
                finally:
                    connection.close()

            with patch("desktop.time.time", return_value=1000), patch("desktop.display_ready", return_value=True):
                for headers in ([('Host', 'localhost:9000'), ('Origin', 'null')],
                                [('Host', 'foreign.example')], [('Host', 'localhost'), ('Host', 'localhost')],
                                [('Host', 'localhost'), ('Sec-Fetch-Mode', 'cors')]):
                    for path in ("/video", "/input"):
                        self.assertEqual(request(path, headers)[0], 403)
                server.video.begin.assert_not_called()
                server.desktop_input.apply.assert_not_called()
                host = [("Host", "127.0.0.1:" + str(server.server_address[1]))]
                self.assertEqual(request("/input", host)[0], 200)
                self.assertEqual(request("/video", host)[0], 409)
                server.desktop_input.apply.assert_called_once_with(json.loads(BODY), 1005000)
                server.video.begin.assert_called_once_with()
                self.assertEqual(request("/health", [("Host", "fixture.example"), ("Origin", "null")])[0], 200)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)
        self.assertFalse(thread.is_alive())


if __name__ == "__main__":
    unittest.main()
