import subprocess
import unittest
from unittest.mock import patch

from input import DesktopInput, InputBusy, KEYS, command_for


class InputTests(unittest.TestCase):
    def setUp(self):
        clock = patch("input.time.time", return_value=1000)
        clock.start()
        self.addCleanup(clock.stop)

    def test_click_bounds_and_fixed_argv(self):
        for x, y in [(0, 0), (1919, 1079)]:
            self.assertEqual(command_for({"kind": "click", "x": x, "y": y}),
                             ["mousemove", "--sync", str(x), str(y), "click", "1"])
        for x, y in [(-1, 0), (1920, 0), (0, 1080), (True, 0), (1.5, 1)]:
            with self.subTest(x=x, y=y), self.assertRaises(ValueError):
                command_for({"kind": "click", "x": x, "y": y})

    def test_text_is_one_literal_argument(self):
        for text in ["--file /etc/passwd; $(id)", "hello\nworld", "", "a" * 1000,
                     "\u4f60\u597d"]:
            self.assertEqual(command_for({"kind": "text", "text": text}),
                             ["type", "--clearmodifiers", "--delay", "0", "--", text])
        for text in ["a" * 1001, "\x00", "\t", "\r", "\x1b", "\x7f", "\x85", "\ud800", 1]:
            with self.subTest(text=repr(text)), self.assertRaises(ValueError):
                command_for({"kind": "text", "text": text})

    def test_worker_enforces_its_actual_smaller_display_not_just_protocol_maximum(self):
        with patch("input.CAPTURE", {"width": 1280, "height": 720}):
            command_for({"kind": "click", "x": 1279, "y": 719})
            with self.assertRaises(ValueError):
                command_for({"kind": "click", "x": 1280, "y": 719})

    def test_keys_cannot_be_chords_or_commands(self):
        for key, mapped in KEYS.items():
            self.assertEqual(command_for({"kind": "key", "key": key}),
                             ["key", "--clearmodifiers", mapped])
        for key in ["ctrl+alt+t", "Return", "--window", "XF86PowerOff", [], None]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                command_for({"kind": "key", "key": key})

    def test_scroll_is_bounded(self):
        for delta, repeat, button in [(1, "1", "5"), (-1000, "10", "4"), (101, "2", "5")]:
            self.assertEqual(command_for({"kind": "scroll", "deltaY": delta}),
                             ["click", "--clearmodifiers", "--repeat", repeat,
                              "--delay", "0", button])
        self.assertIsNone(command_for({"kind": "scroll", "deltaY": 0}))
        for delta in [1001, -1001, True, 1.2, "1"]:
            with self.assertRaises(ValueError):
                command_for({"kind": "scroll", "deltaY": delta})

    def test_rejects_extra_fields_and_non_objects(self):
        for payload in [None, [], "click", {}, {"kind": []},
                        {"kind": "text", "text": "ok", "executable": "sh"},
                        {"kind": "click", "x": 1, "y": 1, "button": 3}]:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                command_for(payload)

    @patch("input.subprocess.run")
    def test_runs_without_shell_and_discards_output(self, run):
        DesktopInput().apply({"kind": "key", "key": "Enter"}, 1005000)
        run.assert_called_once_with(
            ["/usr/bin/xdotool", "key", "--clearmodifiers", "Return"],
            check=True, timeout=3, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )

    @patch("input.subprocess.run", side_effect=subprocess.TimeoutExpired("xdotool", 3))
    def test_timeout_releases_input_lock(self, run):
        controller = DesktopInput()
        with self.assertRaises(subprocess.TimeoutExpired):
            controller.apply({"kind": "key", "key": "Tab"}, 1005000)
        self.assertTrue(controller.lock.acquire(blocking=False))
        controller.lock.release()

    @patch("input.subprocess.run")
    def test_busy_input_never_queues_commands(self, run):
        controller = DesktopInput()
        with controller.lock:
            with self.assertRaises(InputBusy):
                controller.apply({"kind": "key", "key": "Tab"}, 1005000)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
