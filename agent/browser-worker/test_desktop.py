import http.client
import json
import signal
import socket
import subprocess
import threading
import time
import unittest
from email.message import Message
from unittest.mock import Mock, patch

from desktop import DesktopServer, Handler, MAX_BODY, display_ready, main
from input import InputBusy


class HTTPTests(unittest.TestCase):
    def setUp(self):
        clock = patch("input.time.time", return_value=1000)
        clock.start()
        self.addCleanup(clock.stop)
        self.server = DesktopServer(("127.0.0.1", 0))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.close_server)

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(self, method, path, body=None, headers=None):
        headers = dict(headers or {})
        if method == "POST" and path == "/input":
            headers.setdefault("X-RDF-Deadline-At", "1005000")
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def post(self, payload):
        return self.request("POST", "/input", json.dumps(payload).encode(),
                            {"Content-Type": "application/json"})

    @patch("desktop.display_ready")
    def test_health_only_reports_display_readiness(self, ready):
        for available, status, body in [(True, 200, b'{"status":"ready","features":["devtools"]}'),
                                        (False, 503, b'{"status":"unavailable"}')]:
            ready.return_value = available
            result = self.request("GET", "/health")
            self.assertEqual((result[0], result[2]), (status, body))
        self.assertEqual(self.request("GET", "/health?ignored=1")[0], 404)

    @patch("input.subprocess.run")
    def test_input_http_to_fixed_command(self, run):
        self.assertEqual(self.post({"kind": "text", "text": "--help; $(id)"})[0], 200)
        args, kwargs = run.call_args
        self.assertEqual(args[0], ["/usr/bin/xdotool", "type", "--clearmodifiers",
                                   "--delay", "0", "--", "--help; $(id)"])
        self.assertEqual(kwargs["timeout"], 3)
        self.assertNotIn("shell", kwargs)

    @patch("input.subprocess.run")
    def test_invalid_inputs_never_execute(self, run):
        for payload in [{"kind": "key", "key": "ctrl+alt+t"}, [],
                        {"kind": "click", "x": 1920, "y": 0},
                        {"kind": "text", "text": "a" * 1001}]:
            self.assertEqual(self.post(payload)[0], 400)
        run.assert_not_called()

    def test_body_limits_types_and_malformed_json(self):
        self.assertEqual(self.request("POST", "/input", b"",
                                     {"Content-Type": "application/json",
                                      "Content-Length": str(MAX_BODY + 1)})[0], 413)
        self.assertEqual(self.request("POST", "/input", b"{}")[0], 415)
        for body in [b"{", b"\xff", b"[" * 1500]:
            self.assertEqual(self.request("POST", "/input", body,
                                         {"Content-Type": "application/json"})[0], 400)
        self.assertEqual(self.request("POST", "/missing", b"{}")[0], 404)

    def test_rejects_ambiguous_and_unbounded_framing(self):
        for framing, status in [
            (b"Content-Length: 2\r\nContent-Length: 2\r\n", 400),
            (b"Transfer-Encoding: chunked\r\n", 400),
            (b"Content-Length: -1\r\n", 400),
            (b"Content-Length: " + b"9" * 100 + b"\r\n", 413),
            (b"", 400),
        ]:
            with socket.create_connection(self.server.server_address, timeout=3) as connection:
                connection.sendall(b"POST /input HTTP/1.1\r\nHost: localhost\r\n" + framing +
                                   b"Content-Type: application/json\r\n\r\n")
                self.assertIn(str(status).encode(), connection.recv(1024).split(b"\r\n")[0])

    def test_input_failure_statuses(self):
        for error, status, code in [(InputBusy(), 409, "input_busy"),
                                    (OSError(), 503, "input_outcome_unknown"),
                                    (subprocess.TimeoutExpired("xdotool", 3), 408,
                                     "input_outcome_unknown")]:
            with patch.object(self.server.desktop_input, "apply", side_effect=error):
                result = self.post({"kind": "key", "key": "Tab"})
                self.assertEqual(result[0], status)
                self.assertEqual(json.loads(result[2])["code"], code)

    @patch("input.subprocess.run")
    def test_deadline_headers_on_actual_http_requests(self, run):
        for headers, status, code in [
            (b"", 400, "input_rejected"),
            (b"X-RDF-Deadline-At: invalid\r\n", 400, "input_rejected"),
            (b"X-RDF-Deadline-At: 1005000\r\nx-rdf-deadline-at: 1005000\r\n",
             400, "input_rejected"),
            (b"X-RDF-Deadline-At: 1005000,1005001\r\n", 400, "input_rejected"),
            (b"X-RDF-Deadline-At: 99999999999999999\r\n", 400, "input_rejected"),
            (b"X-RDF-Deadline-At: 999999\r\n", 408, "input_expired"),
        ]:
            with self.subTest(headers=headers):
                body = b'{"kind":"key","key":"Enter"}'
                with socket.create_connection(self.server.server_address, timeout=3) as connection:
                    connection.sendall(b"POST /input HTTP/1.1\r\nHost: localhost\r\n" + headers +
                                       b"Content-Type: application/json\r\nContent-Length: " +
                                       str(len(body)).encode() + b"\r\n\r\n" + body)
                    response = http.client.HTTPResponse(connection)
                    response.begin()
                    self.assertEqual(response.status, status)
                    self.assertEqual(json.loads(response.read())["code"], code)
                    response.close()
        run.assert_not_called()

    def test_video_contention_disconnect_cleanup_and_reconnect(self):
        process = Mock()
        started, release, ended = threading.Event(), threading.Event(), threading.Event()

        def stream(child, connection):
            connection.sendall(b"\x00\x00\x00\x01continuous-frame")
            started.set()
            release.wait(timeout=3)
            raise BrokenPipeError()

        def stop():
            self.server.video.process = None
            ended.set()

        with patch("video.subprocess.Popen", return_value=process) as popen, \
                patch.object(self.server.video, "stream", side_effect=stream), \
                patch.object(self.server.video, "_stop", side_effect=stop):
            connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
            try:
                connection.request("GET", "/video")
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader("Content-Type"), "video/h264")
                self.assertEqual(response.getheader("X-RDF-Video-Width"), "1920")
                self.assertEqual(response.getheader("X-RDF-Video-Height"), "1080")
                self.assertEqual(response.getheader("X-RDF-Video-Frame-Rate"), "60")
                self.assertEqual(response.read(4), b"\x00\x00\x00\x01")
                self.assertTrue(started.wait(timeout=2))
                self.assertEqual(self.request("GET", "/video")[0], 409)
                self.assertEqual(popen.call_count, 1)
            finally:
                connection.close()
                release.set()
            self.assertTrue(ended.wait(timeout=2))
            deadline = time.monotonic() + 2
            while self.server.video.busy and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(self.request("GET", "/video")[0], 200)
            self.assertEqual(popen.call_count, 2)

    @patch("video.subprocess.Popen", side_effect=OSError())
    def test_encoder_spawn_failure(self, popen):
        self.assertEqual(self.request("GET", "/video")[0], 503)

    def test_every_connection_has_five_second_timeout(self):
        handler = object.__new__(Handler)
        handler.request = Mock()
        handler.disable_nagle_algorithm = False
        handler.setup()
        handler.connection.settimeout.assert_called_once_with(5)


class ReadinessTests(unittest.TestCase):
    @patch("desktop.subprocess.run")
    def test_bounded_display_probe(self, run):
        run.return_value.returncode = 0
        self.assertTrue(display_ready())
        self.assertEqual(run.call_args.args[0], ["/usr/bin/xdpyinfo", "-display", ":99"])
        self.assertEqual(run.call_args.kwargs["timeout"], 2)
        for failure in [OSError(), subprocess.TimeoutExpired("xdpyinfo", 2)]:
            run.side_effect = failure
            self.assertFalse(display_ready())


class LifecycleTests(unittest.TestCase):
    def test_slow_consumer_and_header_disconnect_always_finish_encoder(self):
        for header_failure in [False, True]:
            with self.subTest(header_failure=header_failure):
                handler = object.__new__(Handler)
                handler.headers = Message()
                handler.headers["Host"] = "localhost:9000"
                handler.server = Mock()
                handler.connection = Mock()
                handler.wfile = Mock()
                handler.send_response = Mock(side_effect=BrokenPipeError() if header_failure else None)
                handler.send_header = Mock()
                handler.end_headers = Mock()
                handler.server.video.stream.side_effect = socket.timeout()
                handler.serve_video()
                handler.server.video.finish.assert_called_once_with(
                    handler.server.video.begin.return_value)
                self.assertTrue(handler.close_connection)

    @patch("desktop.signal.signal")
    @patch("desktop.DesktopServer")
    def test_termination_requests_shutdown_then_closes_all_encoders(self, server_type, register):
        server = server_type.return_value
        signals = {}
        register.side_effect = lambda signum, callback: signals.update({signum: callback})

        def serve(**kwargs):
            signals[signal.SIGTERM](None, None)

        server.serve_forever.side_effect = serve
        main()
        # Shutdown runs on a separate thread to avoid serve_forever deadlock.
        deadline = time.monotonic() + 2
        while not server.shutdown.called and time.monotonic() < deadline:
            time.sleep(0.01)
        server.shutdown.assert_called_once()
        server.server_close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
