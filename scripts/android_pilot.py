"""Shared HTTPS client and lifecycle of a private Android acceptance device."""
import http.client
import json
from pathlib import Path
import re
import ssl
import sys
import time
from urllib.parse import urlsplit
from uuid import UUID, uuid4

DEVICES = "/api/virtual-devices"


class CheckError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise CheckError(message)


def identifier(value):
    try:
        if isinstance(value, str) and str(UUID(value)) == value:
            return value
    except ValueError:
        pass
    raise CheckError("Expected a canonical UUID")


class Farm:
    def __init__(self, url, token_file, ca_file):
        origin = urlsplit(url)
        require(origin.scheme == "https" and origin.hostname and origin.username is None
                and origin.path in ("", "/") and not origin.query and not origin.fragment,
                "Use the HTTPS origin without credentials or a path")
        self.host, self.port = origin.hostname, origin.port or 443
        self.context = ssl.create_default_context(cafile=ca_file)
        self.token = Path(token_file).read_text(encoding="ascii").strip()
        require(re.fullmatch(r"[!-~]{1,4096}", self.token), "Invalid token file")

    def __call__(self, method, path, body=None, key=None):
        headers = {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"}
        if key:
            headers["Idempotency-Key"] = key
        # A redirect must never forward credentials. Keep error bodies out of the report.
        timeout = 240 if path.endswith("/apps/install") else 125 if path.endswith("/adb") else 65
        conn = http.client.HTTPSConnection(self.host, self.port, context=self.context, timeout=timeout)
        try:
            conn.request(method, path, body=None if body is None else json.dumps(body), headers=headers)
            response = conn.getresponse()
            require(200 <= response.status < 300, f"{method} {path}: HTTP {response.status}")
            data = json.loads(response.read(1024 * 1024))
            require(isinstance(data, dict), "Invalid API response")
            return data
        finally:
            conn.close()


class Device:
    def __init__(self, api, host, profile, persistent, timeout):
        self.api = api
        self.timeout = timeout
        self.request_id = None
        self.tag = uuid4().hex
        self.spec = dict(name="rdf-check-" + self.tag, hostId=host, profileId=profile, persistent=persistent)
        print("Creating", self.spec["name"], file=sys.stderr, flush=True)
        try:
            row = api("POST", DEVICES, self.spec, self.tag)
        except (ConnectionError, TimeoutError, http.client.RemoteDisconnected):
            row = api("POST", DEVICES, self.spec, self.tag)
        self.id = identifier(row.get("id"))
        self.path = DEVICES + "/" + self.id
        self.verify(row)
        require(row.get("state") == "off" and not row.get("requestId"), "Unexpected existing device")
        print("Test device", self.id, file=sys.stderr, flush=True)

    def verify(self, row):
        require(row.get("id") == self.id and all(row.get(k) == v for k, v in self.spec.items()),
                "Device identity changed; refusing to modify it")
        return row

    def wait(self, target):
        deadline = time.monotonic() + self.timeout
        while True:
            row = self.verify(self.api("GET", self.path))
            if row.get("state") == target:
                if target == "off":
                    require(not row.get("sessionId") and not row.get("adbAddress"),
                            "A stopped device retained a session or ADB address")
                return row
            require(target != "running" or row.get("state") in ("queued", "starting"),
                    "Launch failed or was cancelled")
            require(time.monotonic() < deadline, "Timed out waiting for " + target)
            time.sleep(2)

    def start(self):
        key = uuid4().hex
        try:
            claim = self.verify(self.api("POST", self.path + "/start", {}, key))
        except (ConnectionError, TimeoutError, http.client.RemoteDisconnected):
            # Reconcile a lost acknowledgement with the original operation key.
            # The measurement still fails, but cleanup has an authenticated claim.
            current = self.verify(self.api("GET", self.path))
            if current.get("state") in ("queued", "starting", "running"):
                replay = self.verify(self.api("POST", self.path + "/start", {}, key))
                self.request_id = identifier(replay.get("requestId"))
            raise
        self.request_id = identifier(claim.get("requestId"))
        row = self.wait("running")
        session = identifier(row.get("sessionId"))
        require(session == claim.get("requestId") == row.get("requestId"), "Different session claimed the device")
        return "/api/sessions/" + session

    def stop(self):
        self.verify(self.api("POST", self.path + "/stop", {}))
        self.wait("off")

    def clean_up(self):
        current = self.verify(self.api("GET", self.path))
        if current.get("state") != "off":
            require(self.request_id and current.get("requestId") == self.request_id,
                    "Unconfirmed lease, inspect the test device before cleanup")
            self.stop()
        else:
            self.wait("off")
        result = self.api("DELETE", self.path, {"confirmId": self.id})
        require(result.get("ok") is True, "Test device deletion not confirmed")


def shell(api, session, *args):
    result = api("POST", session + "/adb", {"argv": ["shell", *args]})
    require(result.get("exitCode") == 0 and not result.get("stderr") and isinstance(result.get("stdout"), str),
            "Android command failed: " + args[0].split()[0])
    return result["stdout"].strip()
