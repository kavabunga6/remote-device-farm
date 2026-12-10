import http.client
import socket
import threading
import unittest
from email.message import Message
from types import SimpleNamespace
from unittest.mock import Mock, patch

from desktop import DesktopServer, Handler, MAX_BODY


class RejectionHTTPTests(unittest.TestCase):
    def test_bounded_rejections_drain_once_and_deliver_complete_response(self):
        server = DesktopServer(("127.0.0.1", 0))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        server.desktop_input.apply = Mock()
        dispatch = Handler.do_POST
        reading = threading.Event()
        sizes = []

        def track_body(handler):
            reader = handler.rfile
            handler.rfile = Mock(wraps=reader)

            def read(size):
                sizes.append(size)
                reading.set()
                return reader.read(size)

            handler.rfile.read.side_effect = read
            dispatch(handler)

        cases = [
            ("/missing", b"{}", (), 404, b'{"error":"Not found"}'),
            ("/missing", b"x" * MAX_BODY, (), 404, b'{"error":"Not found"}'),
            ("/input", b"{}", (), 400,
             b'{"error":"Invalid input deadline","code":"input_rejected"}'),
            ("/input", b"{}", ("X-RDF-Deadline-At: invalid",), 400,
             b'{"error":"Invalid input deadline","code":"input_rejected"}'),
            ("/input", b"{}", ("X-RDF-Deadline-At: 999999",), 408,
             b'{"error":"Input expired","code":"input_expired"}'),
            ("/input", b"{}", ("Content-Type: text/plain",), 415,
             b'{"error":"Expected application/json"}'),
        ]
        with patch("desktop.time.time", return_value=1000), \
                patch.object(Handler, "do_POST", new=track_body), \
                patch("input.subprocess.run") as run:
            thread.start()
            try:
                for path, body, headers, status, expected in cases:
                    with self.subTest(path=path, headers=headers, length=len(body)):
                        reading.clear()
                        sizes.clear()
                        content_type = () if any(h.startswith("Content-Type:") for h in headers) else (
                            "Content-Type: application/json",)
                        request = (f"POST {path} HTTP/1.1", "Host: localhost",
                                   f"Content-Length: {len(body)}", *content_type, *headers, "", "")
                        with socket.create_connection(server.server_address, timeout=3) as connection:
                            connection.sendall("\r\n".join(request).encode("ascii"))
                            # Delay the body until the handler is reading, without sleeps.
                            self.assertTrue(reading.wait(timeout=1), "Rejected before draining body")
                            connection.sendall(body)
                            response = http.client.HTTPResponse(connection)
                            try:
                                response.begin()
                                self.assertEqual(response.status, status)
                                self.assertEqual(response.getheader("Content-Type"), "application/json")
                                self.assertEqual(response.getheader("Content-Length"), str(len(expected)))
                                self.assertEqual(response.getheader("Connection"), "close")
                                self.assertEqual(response.getheader("Cache-Control"), "no-store")
                                self.assertEqual(response.read(), expected)
                                self.assertEqual(connection.recv(1), b"")
                            finally:
                                response.close()
                        self.assertEqual(sizes, [len(body)])
                server.desktop_input.apply.assert_not_called()
                run.assert_not_called()
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)
        self.assertFalse(thread.is_alive())


class RejectionFramingTests(unittest.TestCase):
    def handler(self, headers):
        handler = object.__new__(Handler)
        handler.path = "/missing"
        handler.headers = Message()
        for name, value in headers:
            handler.headers[name] = value
        handler.rfile = Mock()
        handler.reply = Mock()
        handler.server = SimpleNamespace(desktop_input=Mock())
        return handler

    def test_unsafe_framing_is_never_drained(self):
        for headers, status in [
            ([], 400),
            ([("Content-Length", "2"), ("Content-Length", "2")], 400),
            ([("Content-Length", "2"), ("Content-Length", "3")], 400),
            ([("Content-Length", "2"), ("Transfer-Encoding", "chunked")], 400),
            ([("Content-Length", "-1")], 400),
            ([("Content-Length", "invalid")], 400),
            ([("Content-Length", str(MAX_BODY + 1))], 413),
            ([("Content-Length", "9" * 100)], 413),
        ]:
            with self.subTest(headers=headers):
                handler = self.handler(headers)
                handler.do_POST()
                self.assertEqual(handler.reply.call_args.args[0], status)
                handler.rfile.read.assert_not_called()
                handler.server.desktop_input.apply.assert_not_called()

    def test_drain_timeout_uses_existing_socket_bound_without_dispatch(self):
        handler = self.handler([("Content-Length", "2")])
        handler.rfile.read.side_effect = socket.timeout()
        handler.do_POST()
        handler.reply.assert_called_once_with(408, {"error": "Input body timed out"})
        handler.rfile.read.assert_called_once_with(2)
        handler.server.desktop_input.apply.assert_not_called()

    def test_truncated_body_is_not_dispatched(self):
        handler = self.handler([("Content-Length", "2")])
        handler.rfile.read.return_value = b"{"
        handler.do_POST()
        handler.reply.assert_called_once_with(400, {"error": "Truncated body"})
        handler.rfile.read.assert_called_once_with(2)
        handler.server.desktop_input.apply.assert_not_called()


if __name__ == "__main__":
    unittest.main()
