import io
import json
import subprocess
from email.message import Message
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from desktop import Handler, MAX_DEADLINE_AT
from input import DesktopInput, InputExpired


class DeadlineTests(unittest.TestCase):
    def setUp(self):
        clock = patch("desktop.time.time", return_value=1000)
        self.clock = clock.start()
        self.addCleanup(clock.stop)
        runner = patch("input.subprocess.run")
        self.run = runner.start()
        self.addCleanup(runner.stop)
        self.controller = DesktopInput()

    def handler(self, deadlines=("1005000",), payload=None):
        body = json.dumps({"kind": "key", "key": "Enter"} if payload is None else payload).encode()
        handler = object.__new__(Handler)
        handler.path = "/input"
        handler.headers = Message()
        handler.headers["Host"] = "localhost:9000"
        handler.headers["Content-Type"] = "application/json"
        handler.headers["Content-Length"] = str(len(body))
        for deadline in deadlines:
            handler.headers["X-RDF-Deadline-At"] = deadline
        handler.rfile = io.BytesIO(body)
        handler.server = SimpleNamespace(desktop_input=self.controller)
        handler.reply = Mock()
        return handler

    def assert_code(self, handler, status, code):
        handler.reply.assert_called_once()
        args = handler.reply.call_args.args
        self.assertEqual(args[0], status)
        self.assertEqual(args[1]["code"], code)

    def test_deadline_header_mandatory_single_positive_safe_ascii_integer(self):
        for deadlines in [(), ("1005000", "1005000"), ("",), ("0",), ("-1",),
                          ("+1005000",), ("1.5",), ("1e6",), ("NaN",),
                          ("1005000,1005001",), ("\u0661",), (" 1005000",),
                          ("1005000 ",), ("1" * 17,), (str(MAX_DEADLINE_AT + 1),)]:
            with self.subTest(deadlines=deadlines):
                handler = self.handler(deadlines)
                handler.do_POST()
                self.assert_code(handler, 400, "input_rejected")
        self.run.assert_not_called()

    def test_far_future_deadline_is_capped_at_five_seconds_and_not_added_to_payload(self):
        handler = self.handler((str(MAX_DEADLINE_AT),))
        with patch.object(self.controller, "apply") as apply:
            handler.do_POST()
        apply.assert_called_once_with({"kind": "key", "key": "Enter"}, 1005000)
        handler.reply.assert_called_once_with(200, {"ok": True})

    def test_expired_at_http_start_drains_body_without_dispatch(self):
        for now in [1005, 1006]:
            self.clock.return_value = now
            handler = self.handler()
            with patch.object(self.controller, "apply") as apply:
                handler.do_POST()
            apply.assert_not_called()
            self.assertEqual(handler.rfile.tell(), int(handler.headers["Content-Length"]))
            self.assert_code(handler, 408, "input_expired")
        self.run.assert_not_called()

    def test_body_read_cannot_extend_five_second_deadline_ceiling(self):
        for after_read in [1004.75, 1005]:
            with self.subTest(after_read=after_read):
                self.clock.return_value = 1000
                self.run.reset_mock()
                handler = self.handler((str(MAX_DEADLINE_AT),))
                reader = handler.rfile

                def read(length):
                    self.clock.return_value = after_read
                    return reader.read(length)

                handler.rfile = Mock()
                handler.rfile.read.side_effect = read
                handler.do_POST()
                handler.rfile.read.assert_called_once_with(int(handler.headers["Content-Length"]))
                if after_read == 1005:
                    self.assert_code(handler, 408, "input_expired")
                    self.run.assert_not_called()
                else:
                    handler.reply.assert_called_once_with(200, {"ok": True})
                    self.assertEqual(self.run.call_args.kwargs["timeout"], 0.25)

    def test_deferred_dispatch_expiring_before_apply_never_runs_command(self):
        handler = self.handler()
        original = self.controller.apply

        def deferred(payload, deadline_at):
            self.clock.return_value = 1005
            original(payload, deadline_at)

        with patch.object(self.controller, "apply", side_effect=deferred):
            handler.do_POST()
        self.assert_code(handler, 408, "input_expired")
        self.run.assert_not_called()
        self.assertFalse(self.controller.lock.locked())

    def test_deadline_rechecked_after_lock_acquisition(self):
        def acquire(**kwargs):
            self.clock.return_value = 1005
            return True

        self.controller.lock = Mock()
        self.controller.lock.acquire.side_effect = acquire
        handler = self.handler()
        handler.do_POST()
        self.controller.lock.acquire.assert_called_once_with(blocking=False)
        self.controller.lock.release.assert_called_once()
        self.assert_code(handler, 408, "input_expired")
        self.run.assert_not_called()

    def test_timeout_during_execution_is_unknown_and_limited_to_remaining_budget(self):
        self.clock.side_effect = [1000, 1004.75]
        self.run.side_effect = subprocess.TimeoutExpired("xdotool", 0.25)
        handler = self.handler()
        handler.do_POST()
        self.assert_code(handler, 408, "input_outcome_unknown")
        self.assertEqual(self.run.call_args.kwargs["timeout"], 0.25)
        self.assertFalse(self.controller.lock.locked())

    def test_subprocess_timeout_never_exceeds_three_seconds(self):
        handler = self.handler()
        handler.do_POST()
        self.assertEqual(self.run.call_args.kwargs["timeout"], 3)

    def test_real_lock_contention_is_clean_preexecution_busy(self):
        handler = self.handler()
        with self.controller.lock:
            handler.do_POST()
        self.assert_code(handler, 409, "input_busy")
        self.run.assert_not_called()

    def test_subprocess_failures_are_not_misclassified_as_preexecution(self):
        for error in [OSError(), BlockingIOError(), ValueError(),
                      subprocess.CalledProcessError(1, "xdotool")]:
            with self.subTest(error=type(error).__name__):
                self.run.side_effect = error
                handler = self.handler()
                handler.do_POST()
                self.assert_code(handler, 503, "input_outcome_unknown")
                self.assertFalse(self.controller.lock.locked())

    def test_invalid_payload_is_clean_rejection(self):
        handler = self.handler(payload={"kind": "key", "key": "ctrl+alt+t"})
        handler.do_POST()
        self.assert_code(handler, 400, "input_rejected")
        self.run.assert_not_called()

    def test_ambiguous_framing_does_not_gain_a_recognized_rejection_code(self):
        handler = self.handler()
        handler.headers["Content-Length"] = "1"
        handler.do_POST()
        self.assertEqual(handler.reply.call_args.args[0], 400)
        self.assertNotIn("code", handler.reply.call_args.args[1])
        self.run.assert_not_called()

    def test_unicode_limit_counts_codepoints_and_preserves_control_restrictions(self):
        text = "\U0001f680" * 1000
        handler = self.handler(payload={"kind": "text", "text": text})
        handler.do_POST()
        handler.reply.assert_called_once_with(200, {"ok": True})
        self.assertEqual(self.run.call_args.args[0][-1], text)
        self.run.reset_mock()
        for value in [text + "x", "\x00", "\t", "\r", "\x7f", "\x85", "\ud800"]:
            with self.subTest(value=repr(value[:4])):
                handler = self.handler(payload={"kind": "text", "text": value})
                handler.do_POST()
                self.assert_code(handler, 400, "input_rejected")
        self.run.assert_not_called()

    def test_zero_scroll_still_obeys_deadline_without_side_effect(self):
        with self.assertRaises(InputExpired):
            self.controller.apply({"kind": "scroll", "deltaY": 0}, 1000000)
        self.run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
