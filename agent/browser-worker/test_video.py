import signal
import socket
import subprocess
import threading
import unittest
from unittest.mock import Mock, patch

from video import CAPTURE, FFMPEG, Video, capture_settings, encoder_command


class VideoTests(unittest.TestCase):
    def setUp(self):
        # Windows runs these mocked process-group tests without a POSIX runtime.
        self.kill_signal = patch.object(signal, "SIGKILL", 9, create=True)
        self.kill_signal.start()
        self.addCleanup(self.kill_signal.stop)
        self.kill = patch("video.os.killpg", create=True).start()
        self.addCleanup(patch.stopall)
        self.process = Mock(pid=12345)
        self.process.stdout.fileno.return_value = 77
        self.popen = patch("video.subprocess.Popen", return_value=self.process).start()
        self.video = Video()

    def test_exact_continuous_encoder_options_and_private_output(self):
        options = lambda key: FFMPEG[FFMPEG.index(key) + 1]
        self.assertEqual(options("-video_size"), "1920x1080")
        self.assertEqual(options("-framerate"), "60")
        self.assertEqual(options("-crf"), "18")
        self.assertEqual(options("-threads"), "2")
        self.assertEqual(options("-maxrate"), "12000000")
        self.assertEqual(options("-bufsize"), "6000000")
        self.assertEqual(options("-g"), "30")
        self.assertEqual(options("-bf"), "0")
        self.assertEqual(FFMPEG[-1], "pipe:1")
        self.assertNotIn("-vf", FFMPEG)  # Actual X11 capture, no enlargement filter.
        self.assertIs(self.video.begin(), self.process)
        self.popen.assert_called_once_with(
            FFMPEG, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, bufsize=0, start_new_session=True,
        )

    def test_operator_settings_are_bounded_and_invalid_settings_fail_closed(self):
        self.assertEqual(capture_settings({}), CAPTURE)
        for env in ({"RDF_BROWSER_DESKTOP_SIZE": "3840x2160"}, {"RDF_BROWSER_VIDEO_FPS": "61"},
                    {"RDF_BROWSER_VIDEO_FPS": "1;id"}, {"RDF_BROWSER_VIDEO_CRF": "0"},
                    {"RDF_BROWSER_VIDEO_MAX_BITRATE": "16000001"}, {"RDF_BROWSER_VIDEO_FPS": "٦٠"}):
            with self.assertRaises(ValueError):
                capture_settings(env)
        settings = capture_settings({"RDF_BROWSER_DESKTOP_SIZE": "1280x720", "RDF_BROWSER_VIDEO_FPS": "30"})
        command = encoder_command(settings)
        self.assertEqual(command[command.index("-video_size") + 1], "1280x720")
        self.assertEqual(command[command.index("-g") + 1], "15")

    def test_concurrent_viewers_start_only_one_process(self):
        barrier = threading.Barrier(9)
        results = []

        def start():
            barrier.wait()
            results.append(self.video.begin())

        threads = [threading.Thread(target=start) for _ in range(8)]
        for thread in threads:
            thread.start()
        barrier.wait()
        for thread in threads:
            thread.join(timeout=2)
            self.assertFalse(thread.is_alive())
        self.assertEqual(sum(result is self.process for result in results), 1)
        self.popen.assert_called_once()

    def test_finish_reaps_then_allows_reconnect(self):
        self.video.begin()
        self.video.finish(self.process)
        self.process.wait.assert_called_once_with(timeout=1)
        self.process.stdout.close.assert_called_once()
        self.kill.assert_any_call(12345, signal.SIGTERM)
        self.kill.assert_any_call(12345, signal.SIGKILL)
        self.assertIsNone(self.video.process)
        self.assertIs(self.video.begin(), self.process)

    def test_stubborn_encoder_gets_killed_and_reaped(self):
        self.process.wait.side_effect = [subprocess.TimeoutExpired("ffmpeg", 1), 0]
        self.video.begin()
        self.video.finish(self.process)
        self.assertEqual(self.process.wait.call_count, 2)
        self.kill.assert_any_call(12345, signal.SIGKILL)

    def test_unreaped_encoder_prevents_replacement(self):
        self.process.wait.side_effect = subprocess.TimeoutExpired("ffmpeg", 1)
        self.video.begin()
        with self.assertRaises(subprocess.TimeoutExpired):
            self.video.finish(self.process)
        self.assertIsNone(self.video.begin())
        self.assertTrue(self.video.stopped)

    def test_shutdown_reaps_active_encoder_and_is_idempotent(self):
        self.video.begin()
        self.video.shutdown()
        self.video.finish(self.process)
        self.video.shutdown()
        self.assertIsNone(self.video.begin())
        self.process.wait.assert_called_once()

    def test_spawn_failure_does_not_reserve_slot(self):
        self.popen.side_effect = OSError("missing")
        with self.assertRaises(OSError):
            self.video.begin()
        self.assertFalse(self.video.busy)
        self.popen.side_effect = None
        self.assertIs(self.video.begin(), self.process)

    @patch("video.os.set_blocking")
    @patch("video.os.read", side_effect=[b"\x00\x00\x00\x01frame1", b"frame2", b""])
    @patch("video.selectors.DefaultSelector")
    def test_multiple_frames_stream_without_files(self, selector, read, blocking):
        selector.return_value.__enter__.return_value.select.return_value = [(Mock(), 1)]
        connection = Mock()
        self.video.stream(self.process, connection)
        self.assertEqual(connection.sendall.call_count, 2)
        blocking.assert_called_once_with(77, False)
        read.assert_called_with(77, 65536)

    @patch("video.time.monotonic", side_effect=[0, 1, 6])
    @patch("video.os.set_blocking")
    @patch("video.selectors.DefaultSelector")
    def test_stalled_stdout_is_bounded(self, selector, blocking, clock):
        selected = selector.return_value.__enter__.return_value
        selected.select.return_value = []
        connection = Mock()
        self.video.stream(self.process, connection)
        selected.select.assert_called_once_with(0.25)
        connection.sendall.assert_not_called()

    @patch("video.os.set_blocking")
    @patch("video.os.read", return_value=b"frame")
    @patch("video.selectors.DefaultSelector")
    def test_slow_consumer_timeout_propagates_to_handler_cleanup(self, selector, read, blocking):
        selector.return_value.__enter__.return_value.select.return_value = [(Mock(), 1)]
        connection = Mock()
        connection.sendall.side_effect = socket.timeout()
        with self.assertRaises(socket.timeout):
            self.video.stream(self.process, connection)


if __name__ == "__main__":
    unittest.main()
