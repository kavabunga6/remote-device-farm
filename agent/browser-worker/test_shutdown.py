"""Source-level lifecycle regression tests; no display, encoder, or POSIX shell."""

import signal
import socket
import subprocess
import threading
import unittest
from unittest.mock import Mock, patch

from desktop import DesktopServer, main


class ShutdownTests(unittest.TestCase):
    def test_sigterm_reaps_encoder_while_stream_waits(self):
        # Simulate a stream stuck waiting for output or a slow HTTP consumer.
        for phase in ["stdout", "consumer"]:
            with self.subTest(phase=phase):
                self.check_shutdown(phase)

    def check_shutdown(self, phase):
        waiting, release, shutdown_requested = (threading.Event() for _ in range(3))
        errors = []
        process = Mock(pid=12345)
        process.wait.side_effect = [subprocess.TimeoutExpired("ffmpeg", 1), 0]
        process.stdout.fileno.return_value = 77
        connection = Mock()

        def blocked(*args):
            waiting.set()
            if not release.wait(timeout=3):
                raise AssertionError("Shutdown waited for stream IO")
            if phase == "consumer":
                raise socket.timeout()
            return []

        with patch("video.subprocess.Popen", return_value=process), \
                patch("video.os.killpg", create=True) as kill, \
                patch.object(signal, "SIGKILL", 9, create=True), \
                patch("video.os.set_blocking") as nonblocking, \
                patch("video.os.read", return_value=b"frame") as read, \
                patch("video.selectors.DefaultSelector") as selectors, \
                patch("desktop.signal.signal") as register:
            selected = selectors.return_value.__enter__.return_value
            if phase == "stdout":
                selected.select.side_effect = blocked
            else:
                selected.select.return_value = [(Mock(), 1)]
                connection.sendall.side_effect = blocked
            server = DesktopServer(("127.0.0.1", 0))
            child = server.video.begin()

            def stream():
                try:
                    server.video.stream(child, connection)
                except (OSError, ValueError) as error:
                    if not isinstance(error, socket.timeout):
                        errors.append(error)
                except BaseException as error:
                    errors.append(error)
                finally:
                    server.video.finish(child)

            thread = threading.Thread(target=stream, daemon=True)
            callbacks = {}
            register.side_effect = lambda sig, callback: callbacks.update({sig: callback})

            def serve(**kwargs):
                callbacks[signal.SIGTERM](None, None)
                self.assertTrue(shutdown_requested.wait(timeout=1))

            try:
                thread.start()
                self.assertTrue(waiting.wait(timeout=1))
                with patch("desktop.DesktopServer", return_value=server), \
                        patch.object(server, "serve_forever", side_effect=serve), \
                        patch.object(server, "shutdown", side_effect=shutdown_requested.set):
                    main()
                self.assertTrue(thread.is_alive(), "Stream must still be waiting during reap")
                self.assertTrue(server.video.stopped)
                self.assertIsNone(server.video.process)
                self.assertIsNone(server.video.begin())
                self.assertEqual(process.wait.call_count, 2)
                kill.assert_any_call(12345, signal.SIGTERM)
                kill.assert_any_call(12345, signal.SIGKILL)
                process.stdout.close.assert_called_once()
                nonblocking.assert_called_once_with(77, False)
                if phase == "stdout":
                    read.assert_not_called()
                    selected.select.assert_called_once_with(0.25)
            finally:
                release.set()
                thread.join(timeout=2)
                server.server_close()
            self.assertFalse(thread.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(process.wait.call_count, 2, "Finishing must not reap twice")


if __name__ == "__main__":
    unittest.main()
