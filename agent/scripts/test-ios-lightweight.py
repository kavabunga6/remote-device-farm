import importlib.util
import os
from pathlib import Path
import plistlib
import tempfile
import unittest
from threading import Barrier
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("lightweight", Path(__file__).with_name("ios-lightweight.py"))
profile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(profile)
UDID = "11111111-2222-4333-8444-555555555555"


class SimulatorProfile(unittest.TestCase):
    def test_strict_scope(self):
        for identifier in ("booted", "host", "../../etc", UDID + "/test"):
            with self.assertRaises(ValueError):
                profile.prepare(identifier)
        self.assertTrue({"com.apple.chronod", "com.apple.PosterBoard"} <= set(profile.SERVICES))
        for service in ("SpringBoard", "apsd", "tccd", "backboardd", "installd", "securityd"):
            self.assertNotIn("com.apple." + service, profile.SERVICES)

    def test_verify_requires_disabled_and_not_running(self):
        disabled = "\n".join(f'"{name}" => disabled' for name in profile.SERVICES)
        simultaneous = Barrier(2)

        def read(command, *, text, timeout):
            self.assertEqual(command[:5], ["/usr/bin/xcrun", "simctl", "spawn", UDID, "launchctl"])
            self.assertTrue(text)
            self.assertEqual(timeout, 15)
            simultaneous.wait(timeout=3)
            return snapshots[tuple(command[5:])]

        overrides = ("print-disabled", "system")
        jobs = ("list",)
        with patch.object(profile.subprocess, "check_output", side_effect=read):
            snapshots = {overrides: disabled, jobs: "1 0 com.apple.SpringBoard"}
            profile.verify(UDID)
            snapshots[overrides] = ""
            with self.assertRaises(RuntimeError):
                profile.verify(UDID)
            snapshots = {overrides: disabled, jobs: "31 0 com.apple.chronod"}
            with self.assertRaises(RuntimeError):
                profile.verify(UDID)

    def test_verify_propagates_timeout_from_either_query(self):
        for failed in ("print-disabled", "list"):
            def read(command, **kwargs):
                if command[5] == failed:
                    raise profile.subprocess.TimeoutExpired(command, kwargs["timeout"])
                return ""
            with patch.object(profile.subprocess, "check_output", side_effect=read), self.assertRaises(profile.subprocess.TimeoutExpired):
                profile.verify(UDID)


@unittest.skipUnless(os.name == "posix", "CoreSimulator uses Unix directory handles")
class SimulatorFiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enter_patch = patch.object(profile, "ROOT", tmp.name)
        self.enter_patch.start()
        self.addCleanup(self.enter_patch.stop)
        self.root = Path(tmp.name)
        self.device = self.root / ("com.apple.CoreSimulator.SimDevice." + UDID)
        self.plist = self.device / profile.PLIST

    def test_repeated_cleanup(self):
        profile.prepare(UDID)
        raw = self.plist.read_bytes()
        self.assertTrue(raw.startswith(b"bplist00"))
        self.assertEqual(plistlib.loads(raw), dict.fromkeys(profile.SERVICES, True))
        other = self.device / "launchd.log"
        other.touch()
        profile.cleanup(UDID)
        profile.cleanup(UDID)
        self.assertEqual(list(self.device.iterdir()), [other])

    def test_preserve_existing(self):
        self.device.mkdir(mode=0o700)
        self.plist.write_bytes(b"existing")
        with self.assertRaises(FileExistsError):
            profile.prepare(UDID)
        profile.cleanup(UDID)
        self.assertEqual(self.plist.read_bytes(), b"existing")

    def test_reject_unsafe_directory(self):
        self.device.symlink_to(self.root)
        with self.assertRaises(OSError):
            profile.prepare(UDID)
        self.assertFalse((self.root / profile.PLIST).exists())
        self.device.unlink()
        self.device.mkdir()
        self.device.chmod(0o755)
        with self.assertRaises(PermissionError):
            profile.prepare(UDID)


if __name__ == "__main__":
    unittest.main()
