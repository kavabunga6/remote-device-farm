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


class ApiError(CheckError):
    def __init__(self, method, path, status):
        super().__init__(f"{method} {path}: HTTP {status}")
        self.status = status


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
        if method == "DELETE" and isinstance(body, dict) and body.get("dataAction") in ("save", "discard"):
            headers["X-RDF-Session-Action"] = body["dataAction"]
        # A redirect must never forward credentials. Keep error bodies out of the report.
        timeout = 240 if path.endswith("/apps/install") else 125 if path.endswith("/adb") else 65
        conn = http.client.HTTPSConnection(self.host, self.port, context=self.context, timeout=timeout)
        try:
            conn.request(method, path, body=None if body is None else json.dumps(body), headers=headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raise ApiError(method, path, response.status)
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
        print("Test device", self.id, file=sys.stderr, flush=True)
        self.verify(row)
        require(row.get("state") == "off" and row.get("requestId") is None
                and row.get("sessionId") is None, "Unexpected existing device")

    def verify(self, row):
        # The disk flag changes only once the stopping session has been released.
        require(row.get("id") == self.id and all(row.get(k) == v for k, v in self.spec.items()
                                                 if k != "persistent" or row.get("state") != "stopping"),
                "Device identity changed; refusing to modify it")
        return row

    def current(self):
        row = self.verify(self.api("GET", self.path))
        require(row.get("requestId") == self.request_id and
                row.get("sessionId") in (None, self.request_id),
                f"Lease changed on {self.id}, inspect before cleanup")
        return row

    def wait(self, target):
        deadline = time.monotonic() + self.timeout
        while True:
            row = self.current()
            if row.get("state") == target:
                if target == "off":
                    require(not row.get("sessionId") and not row.get("adbAddress"),
                            "A stopped device retained a session or ADB address")
                return row
            require(target != "running" or row.get("state") in ("queued", "starting"),
                    "Launch failed or was cancelled")
            require(time.monotonic() < deadline, "Timed out waiting for " + target)
            time.sleep(2)

    def start(self, save_on_stop=False):
        require(self.current().get("state") == "off", "Device already in use")
        key = uuid4().hex
        body = {"expectedRequestId": self.request_id}
        if save_on_stop:
            body["saveOnStop"] = True
        try:
            claim = self.verify(self.api("POST", self.path + "/start", body, key))
        except (ConnectionError, TimeoutError, http.client.RemoteDisconnected):
            # Reconcile a lost acknowledgement with the original operation key.
            # The measurement still fails, but cleanup has an authenticated claim.
            current = self.verify(self.api("GET", self.path))
            if current.get("state") in ("queued", "starting", "running"):
                replay = self.verify(self.api("POST", self.path + "/start", body, key))
                self.request_id = identifier(replay.get("requestId"))
            raise
        self.request_id = identifier(claim.get("requestId"))
        row = self.wait("running")
        session = identifier(row.get("sessionId"))
        require(session == claim.get("requestId") == row.get("requestId"), "Different session claimed the device")
        if save_on_stop:
            expected = "saved" if self.spec["persistent"] else "temporary"
            require(row.get("diskMode") == expected, "Unexpected disk mode or saveOnStop unsupported")
        return "/api/sessions/" + session

    def stop(self, action=None):
        row = self.current()
        require(self.request_id is not None, "No confirmed launch")
        if action is not None:
            require(action in ("save", "discard") and row.get("state") == "running"
                    and row.get("sessionId") == self.request_id, "Invalid disk decision")
        if row.get("state") == "running":
            # Never stop by device ID alone. Another run may have won the race.
            require(row.get("sessionId") == self.request_id, "Missing session ID")
            body = {"dataAction": action, "confirmId": self.request_id} if action else None
            result = self.api("DELETE", "/api/sessions/" + self.request_id, body)
            require(result.get("ok") is True and result.get("id") == self.request_id,
                    "Session stop not confirmed")
            if action:
                self.spec["persistent"] = action == "save"
        elif row.get("state") in ("queued", "starting"):
            self.api("POST", self.path + "/stop", {"expectedRequestId": self.request_id})
        else:
            require(row.get("state") == "stopping", "Unexpected lease state")
        self.wait("off")

    def clean_up(self):
        current = self.current()
        if current.get("state") != "off":
            self.stop()
        else:
            self.wait("off")
        result = self.api("DELETE", self.path, {"confirmId": self.id, "expectedRequestId": self.request_id})
        require(result.get("ok") is True, "Test device deletion not confirmed")


def shell(api, session, *args):
    result = api("POST", session + "/adb", {"argv": ["shell", *args]})
    require(result.get("exitCode") == 0 and not result.get("stderr") and isinstance(result.get("stdout"), str),
            "Android command failed: " + args[0].split()[0])
    return result["stdout"].strip()
