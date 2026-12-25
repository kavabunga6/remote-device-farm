"""Offline checks for the load driver. No network or real agent required."""
from contextlib import redirect_stderr
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
SPEC = spec_from_file_location("capacity", ROOT / "check-android-capacity.py")
capacity = module_from_spec(SPEC)
SPEC.loader.exec_module(capacity)


class Fake:
    def __init__(self, fail=""):
        self.lock = threading.Lock()
        self.fail = fail
        self.devices = {}
        self.peak = 0
        self.stopped = set()
        self.started = set()
        self.probes = 0
        self.time = 0

    def sleep(self, seconds):
        self.time += seconds

    def __call__(self, method, path, body=None, key=None):
        with self.lock:
            if path == "/api/hosts":
                used = sum(row["state"] == "running" for row in self.devices.values())
                self.peak = max(self.peak, used)
                return {"hosts": [dict(id="h", slots=128, status="online", usedSlots=used + int(self.fail == "busy"),
                                       metrics={"cpuUsagePercent": 0, "hostIp": "private"})]}
            if path == "/api/queue":
                return dict(entries=[{}] if self.fail == "queue" else [], maxEntries=3)
            if path == "/api/virtual-devices":
                assert method == "POST" and body["persistent"] is False
                uid = str(uuid4())
                self.devices[uid] = dict(body, id=uid, state="off")
                return self.devices[uid].copy()
            if path.endswith("/adb"):
                row = next(item for item in self.devices.values() if item["sessionId"] == path.split("/")[3])
                assert row["state"] == "running"
                self.probes += 1
                if self.fail == "adb" and self.probes > 8:
                    raise TimeoutError("do not log secrets")
                value = "1" if body["argv"][-1] == "sys.boot_completed" else (
                    "35" if self.fail == "same" or row["profileId"] == "a" else "36")
                return dict(exitCode=0, stdout=value)
            if method == "DELETE" and path.startswith("/api/sessions/"):
                session = path.split("/")[3]
                row = next(item for item in self.devices.values() if item.get("sessionId") == session)
                assert body is None and row["requestId"] == session and row["state"] == "running"
                self.stopped.add(row["id"])
                row.update(state="off", sessionId=None)
                return {"ok": True, "id": session}
            uid = path.split("/")[3]
            row = self.devices[uid]
            if path.endswith("/start"):
                assert key and body == {"expectedRequestId": row.get("requestId")}
                claim = str(uuid4())
                row.update(state="running", requestId=claim, sessionId=claim)
                self.started.add(uid)
                if self.fail == "launch":
                    row.update(state="queued", sessionId=None)
            elif path.endswith("/stop"):
                assert uid in self.started and body == {"expectedRequestId": row["requestId"]}
                self.stopped.add(uid)
                row.update(state="off", sessionId=None)
            elif method == "DELETE":
                assert body == {"confirmId": uid, "expectedRequestId": row["requestId"]} and uid in self.stopped
                if self.fail == "delete":
                    raise RuntimeError("sensitive content")
                del self.devices[uid]
                return {"ok": True}
            elif row.get("state") == "running" and self.fail == "replace" and self.peak >= 4:
                row["requestId"] = str(uuid4())
            return row.copy()


class TestCapacity(unittest.TestCase):
    def measure(self, fake, count=4, parallel=2):
        with patch.object(capacity.time, "sleep", fake.sleep), patch.object(capacity.time, "monotonic", lambda: fake.time), redirect_stderr(StringIO()):
            return capacity.run(fake, "h", ["a", "b"], count, parallel, 20, 30)

    def test_load_steps_keep_every_slot_until_last_probe(self):
        for count in (2, 3, 5, 31, 32, 33, 128):
            for parallel in (1, 2, 3):
                with self.subTest(count=count, parallel=parallel):
                    fake = Fake()
                    report = self.measure(fake, count, parallel)
                    self.assertTrue(report["passed"], report["error"])
                    self.assertEqual(fake.peak, count)
                    self.assertEqual(report["heldSeconds"], 20)
                    self.assertEqual(report["totals"]["adbChecks"], 3 * count)
                    self.assertEqual(report["totals"]["cleanupSeconds"]["n"], count)
                    self.assertEqual(fake.started, fake.stopped)
                    self.assertEqual(fake.devices, {})
                    self.assertNotIn("private", str(report))
                    self.assertEqual(report["hostSamples"][-1]["cpuUsagePercent"], 0)

    def test_reject_unsafe_configuration_and_nonempty_queue(self):
        for count, parallel in [(1, 1), (129, 1), (4, 4), (4, 0)]:
            with self.assertRaises(capacity.CheckError):
                self.measure(Fake(), count, parallel)
        with self.assertRaises(capacity.CheckError):
            self.measure(Fake("busy"))
        fake = Fake("queue")
        self.assertFalse(self.measure(fake)["passed"])
        self.assertFalse(fake.started)

    def test_cleanup_after_faults_and_recovery_ids(self):
        for fault in ("adb", "launch", "delete", "same", "replace"):
            with self.subTest(fault=fault):
                fake = Fake(fault)
                report = self.measure(fake)
                self.assertFalse(report["passed"])
                self.assertNotIn("sensitive", str(report))
                self.assertNotIn("secrets", str(report))
                self.assertEqual(set(report["totals"]["cleanupPending"]), set(fake.devices))
                if fault == "adb":
                    self.assertEqual(report["totals"]["adbErrors"], 4)
                if fault == "replace":
                    self.assertFalse(fake.stopped)
                else:
                    self.assertEqual(fake.stopped, fake.started)
                if fault not in ("delete", "replace"):
                    self.assertFalse(fake.devices)

    def test_nearest_rank_without_fabricated_samples(self):
        self.assertEqual(capacity.distribution([]), {"n": 0, "p50": None, "p95": None})
        self.assertEqual(capacity.distribution([None, *range(20, 0, -1)]), {"n": 20, "p50": 10, "p95": 19})


if __name__ == "__main__":
    unittest.main()
