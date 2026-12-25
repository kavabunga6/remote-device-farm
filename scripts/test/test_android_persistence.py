"""Offline contract of the destructive boundary and the D5 acceptance loop."""
import contextlib
import importlib.util
import io
from pathlib import Path
import random
import sys
import ssl
import tempfile
import unittest
from unittest import mock
from uuid import UUID

SPEC = importlib.util.spec_from_file_location("check_persistence", Path(__file__).parents[1] / "check-android-persistence.py")
check = importlib.util.module_from_spec(SPEC)
with mock.patch.object(sys, 'path', [str(Path(__file__).parents[1]), *sys.path]):
    SPEC.loader.exec_module(check)
APP = str(UUID(int=999))
PACKAGE = "org.example.acceptance"


class FakeFarm:
    def __init__(self, fault=None):
        self.fault = fault
        self.devices = {}
        self.sessions = []
        self.installs = []
        self.deleted = []
        self.keys = set()
        self.actions = []
        self.rejections = []
        self.pending = None

    def __call__(self, method, path, body=None, key=None):
        if path == check.DEVICES:
            assert method == "POST" and key and key not in self.keys
            self.keys.add(key)
            identity = str(UUID(int=len(self.devices) + 1))
            self.devices[identity] = dict(body, id=identity, state="off", sessionId=None)
            self.data = {}
            return {**self.devices[identity], **({"name": "unrelated"} if self.fault == "identity" else {})}
        if path.startswith(check.DEVICES + "/"):
            identity, _, action = path[len(check.DEVICES) + 1:].partition("/")
            row = self.devices[identity]
            assert identity not in self.deleted
            if method == "GET" and self.pending:
                result, self.pending = self.pending, None
                return result
            if action == "start":
                if self.fault == "dropped" and key in self.keys:
                    assert key == self.start_key and row["state"] == "running" and body == self.start_body
                    return row.copy()
                assert key and key not in self.keys
                expected = {"expectedRequestId": row.get("requestId")}
                assert body in (expected, {**expected, "saveOnStop": True})
                self.start_key, self.start_body = key, body
                self.keys.add(key)
                if self.fault == "loss" or (not row["persistent"] and self.fault != "leak"):
                    self.data.clear()
                session = str(UUID(int=len(self.sessions) + 100))
                self.sessions.append(session)
                row.update(state="running", requestId=session, sessionId=session)
                row["diskMode"] = "saved" if row["persistent"] else (
                    "temporary" if body.get("saveOnStop") and self.fault != "unsupported" else None)
                self.row = row
                if self.fault == "dropped":
                    raise TimeoutError()
            if action == "stop":
                assert row["state"] == "running" and body in ({"dataAction": "save"}, {
                    "dataAction": "discard", "confirmId": row["sessionId"], "expectedRequestId": row["requestId"]})
                if self.fault == "ignored":
                    return row.copy()
                if self.fault == "wrong_stop":
                    row.update(state="off", sessionId=None)
                self.rejections.append("route")
                raise check.ApiError(method, path, 400)
            if method == "DELETE":
                assert row["state"] == "off" and body["confirmId"] == identity and "expectedRequestId" in body
                if body["expectedRequestId"] != row.get("requestId"):
                    self.rejections.append("stale_delete")
                    raise check.ApiError(method, path, 403 if self.fault == "denied" else 409)
                self.deleted.append(identity)
                return {"ok": True}
            return row.copy()
        if method == "DELETE":
            assert self.row["state"] == "running" and path == "/api/sessions/" + self.row["sessionId"]
            if body is not None and body["confirmId"] != self.row["sessionId"]:
                assert body["confirmId"] in self.sessions[:-1]
                self.rejections.append("stale_session")
                raise check.ApiError(method, path, 400)
            self.pending = dict(self.row, state="stopping")
            if body:
                assert self.row["diskMode"] and body["dataAction"] in ("save", "discard")
                self.actions.append(body["dataAction"])
                self.row["persistent"] = body["dataAction"] == "save"
            self.row.update(state="off", sessionId=None, diskMode=None)
            if self.fault == "stale":
                self.row["adbAddress"] = "stale.invalid:5555"
            return {"ok": True, "id": self.sessions[-1]}
        assert method == "POST" and self.row["state"] == "running"
        assert path.startswith("/api/sessions/" + self.sessions[-1] + "/")
        if path.endswith("/apps/install"):
            assert body == {"appId": APP}
            self.installs.append(self.sessions[-1])
            self.data["package"] = PACKAGE
            return {"ok": self.fault != "install", "app": {"id": APP}}
        assert path.endswith("/adb")
        shell, cmd, *args = body["argv"]
        assert shell == "shell"
        out = ""
        if cmd == "getprop":
            version = "14" if self.fault == "version" else self.row["profileId"]
            out = version if args[0].endswith("release") else str(int(version) + 20)
        elif cmd == "pm":
            out = "package:android\npackage:" + self.data.get("package", "system")
        elif cmd == "settings":
            if "put" in args:
                self.data["setting"] = args[-1]
            else:
                out = self.data.get("setting", "2147483647")
        elif cmd.startswith("echo "):
            self.data["file"] = cmd.split()[1]
        elif cmd == "ls":
            out = "rdf-" + self.data.get("file", "missing")
        elif cmd == "cat":
            out = "wrong" if self.fault == "corrupt" else self.data["file"]
        else:
            assert cmd == "sync"
        return dict(stdout=out, stderr="", exitCode=0)


class AcceptanceTest(unittest.TestCase):
    def setUp(self):
        delay = mock.patch("time.sleep")
        delay.start()
        self.addCleanup(delay.stop)

    def exercise(self, farm, cycles=2, save_on_stop=False):
        with contextlib.redirect_stderr(io.StringIO()):
            return check.run(farm, "fixture", ["14", "15"], APP, PACKAGE, cycles, 60, save_on_stop)

    def test_only_created_devices_are_used_and_deleted_at_cycle_boundaries(self):
        for cycles in (2, 3, 20):
            farm = FakeFarm()
            self.assertEqual(len(self.exercise(farm, cycles)), 2)
            self.assertEqual(len(farm.sessions), 2 * (cycles + 3))
            self.assertEqual(len(farm.installs), 4)
            self.assertEqual(farm.deleted, list(farm.devices))
        for cycles in (-1, 0, 1, 21):
            farm = FakeFarm()
            with self.assertRaises(check.CheckError):
                self.exercise(farm, cycles)
            self.assertFalse(farm.devices)

    def test_launch_disconnect_or_a_false_positive_fails_and_releases_only_test_devices(self):
        for fault in ("dropped", "loss", "leak", "corrupt", "install", "version"):
            with self.subTest(fault=fault):
                farm = FakeFarm(fault)
                with self.assertRaises(TimeoutError if fault == "dropped" else check.CheckError):
                    self.exercise(farm)
                self.assertEqual(farm.deleted, list(farm.devices))
        for fault in ("identity", "stale"):
            farm = FakeFarm(fault)
            with self.assertRaises(check.CheckError):
                self.exercise(farm)
            self.assertFalse(farm.deleted)

    def test_explicit_decisions_verify_both_versions_and_clean_restart(self):
        for cycles in (2, 3, 20):
            farm = FakeFarm()
            report = self.exercise(farm, cycles, True)
            self.assertEqual([result["savedRestarts"] for result in report], [cycles - 1] * 2)
            self.assertEqual([result["cleanRestarts"] for result in report], [1, 1])
            self.assertEqual(len(farm.sessions), 2 * (cycles + 1))
            self.assertEqual(len(farm.installs), 2)
            self.assertEqual(farm.actions, (["save"] * (cycles - 1) + ["discard"] * 2) * 2)
            self.assertEqual(farm.rejections.count("stale_delete"), 2 * (cycles - 1))
            self.assertEqual(farm.rejections.count("route"), 4)
            self.assertEqual(farm.rejections.count("stale_session"), 2)
            self.assertEqual(farm.deleted, list(farm.devices))

    def test_explicit_decisions_fail_closed(self):
        for fault in ("dropped", "loss", "leak", "corrupt", "unsupported", "ignored", "wrong_stop", "denied"):
            with self.subTest(fault=fault):
                farm = FakeFarm(fault)
                with self.assertRaises(TimeoutError if fault == "dropped" else check.CheckError):
                    self.exercise(farm, save_on_stop=True)
                self.assertEqual(farm.deleted, list(farm.devices))

    def test_generated_lease_sequences_never_adopt_another_request(self):
        rng = random.Random(24501)
        for i in range(60):
            farm = FakeFarm()
            with self.subTest(i=i), contextlib.redirect_stderr(io.StringIO()):
                device = check.Device(farm, "fixture", "14", False, 60)
                row = farm.devices[device.id]
                saved = False
                for _ in range(rng.randrange(9)):
                    device.start(True)
                    self.assertEqual(row["diskMode"], "saved" if saved else "temporary")
                    self.assertEqual(device.request_id, row["sessionId"])
                    action = rng.choice(["save", "discard", None])
                    device.stop(action)
                    saved = saved if action is None else action == "save"
                    self.assertEqual((row["state"], row["persistent"]), ("off", saved))
                    self.assertEqual(device.request_id, row["requestId"])
                state = rng.choice(["off", "queued", "starting", "running", None])
                if state:
                    other = str(UUID(int=1000 + i))
                    row.update(state=state, requestId=other, sessionId=other if state == "running" else None)
                    before = row.copy()
                    for operation in (device.start, device.stop, device.clean_up):
                        with self.assertRaisesRegex(check.CheckError, device.id):
                            operation()
                    self.assertEqual(row, before)
                    self.assertFalse(farm.deleted or farm.pending or farm.rejections)
                else:
                    device.clean_up()
                    self.assertEqual(farm.deleted, [device.id])

    def test_tls_only_no_redirect_or_token_in_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            token = Path(tmp) / "token"
            token.write_text("test-only-value", encoding="ascii")
            for invalid in ("http://example.test", "https://user@example.test", "https://example.test/page"):
                with self.assertRaises(check.CheckError):
                    check.Farm(invalid, token, None)
            farm = check.Farm("https://example.test", token, None)
            self.assertTrue(farm.context.check_hostname)
            self.assertEqual(farm.context.verify_mode, ssl.CERT_REQUIRED)
            with mock.patch.object(check.http.client, "HTTPSConnection") as constructor:
                conn = constructor.return_value
                conn.getresponse.return_value.status = 302
                with self.assertRaises(check.CheckError) as caught:
                    farm("GET", check.DEVICES)
                self.assertNotIn("test-only-value", str(caught.exception))
                self.assertEqual(conn.request.call_count, 1)
                conn.close.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
