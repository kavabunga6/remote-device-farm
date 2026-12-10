"""Real loopback HTTP/TLS with stock Selenium; the remote worker is modeled."""
import base64
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import remote_chrome as example

TOKEN = "synthetic-python-selenium-token"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0o0AAAAASUVORK5CYII=")


@contextmanager
def farm(mode="ok", location=None, tls=None):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def handle_command(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            requests.append((self.command, self.path, self.headers.get("Authorization"), json.loads(body) if body else None))
            creating = self.command == "POST" and self.path == "/wd/hub/session"
            if creating and mode == "disconnect":
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            if creating and mode == "slow":
                time.sleep(0.15)
            status, value = 200, None
            if creating:
                value = {"sessionId": "driver-1", "capabilities": {"browserName": "chrome", "browserVersion": "156.0.8078.114"}}
            elif self.path.endswith("/title"):
                value = "QA"
            elif self.path.endswith("/element"):
                value = {"element-6066-11e4-a52e-4f735466cecf": "element-1"}
            elif self.path.endswith("/screenshot"):
                value = base64.b64encode(PNG).decode()
            if (self.command == "DELETE" and mode == "quit_failure") or (self.path.endswith("/title") and mode == "command_failure"):
                status, value = 500, {"error": "unknown error", "message": "SECRET provider body " + TOKEN, "stacktrace": "SECRET stack"}
            payload = json.dumps({"value": value}).encode()
            self.send_response(302 if creating and mode == "redirect" else status)
            if creating and mode == "redirect":
                self.send_header("Location", location)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            try:
                if creating and mode == "drip":
                    for byte in payload:
                        self.wfile.write(bytes([byte]))
                        time.sleep(0.005)
                else:
                    self.wfile.write(payload)
            except OSError:
                pass

        do_GET = do_POST = do_DELETE = handle_command

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    if tls:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(*tls)
        server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield ("https" if tls else "http") + "://127.0.0.1:" + str(server.server_port), requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def environment(base, **extra):
    return {"RDF_URL": base, "RDF_TOKEN": TOKEN, "TEST_URL": "https://authorized.example.test/", "TEST_TITLE": "QA", **extra}


class RemoteChromeTests(unittest.TestCase):
    def cli(self, env):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, env, clear=True), redirect_stdout(stdout), redirect_stderr(stderr):
            code = example.main()
        text = stdout.getvalue() + stderr.getvalue()
        self.assertNotIn(TOKEN, text)
        self.assertNotIn("SECRET", text)
        self.assertNotIn("Traceback", text)
        return code, text

    def test_stock_remote_authenticates_every_command_and_confirms_quit(self):
        with tempfile.TemporaryDirectory() as tmp, farm() as (base, requests):
            output = Path(tmp) / "result.png"
            config = example.settings(environment(base, BROWSER_VERSION="156.0.8078.114", TEST_SELECTOR="#qa",
                RDF_HOST_ID="browser-lab", RDF_DEVICE_ID="chromium-1"))
            config = example.Settings(**{**config.__dict__, "screenshot": "result.png"})
            with patch.object(example.Path, "cwd", return_value=Path(tmp)), patch("selenium.webdriver.common.selenium_manager.SeleniumManager.binary_paths", side_effect=AssertionError("must remain remote")):
                example.run(config)
            self.assertEqual(output.read_bytes(), PNG)
            self.assertEqual([r[:2] for r in requests], [
                ("POST", "/wd/hub/session"), ("POST", "/wd/hub/session/driver-1/url"),
                ("GET", "/wd/hub/session/driver-1/title"), ("POST", "/wd/hub/session/driver-1/element"),
                ("GET", "/wd/hub/session/driver-1/screenshot"), ("DELETE", "/wd/hub/session/driver-1")])
            self.assertTrue(all(r[2] == "Bearer " + TOKEN for r in requests))
            caps = requests[0][3]["capabilities"]["alwaysMatch"]
            self.assertEqual(caps["browserName"], "chrome")
            self.assertEqual(caps["rdf:options"]["deviceId"], "chromium-1")
            self.assertNotIn(TOKEN, json.dumps([r[3] for r in requests]))
            self.assertNotIn(TOKEN, repr(config))
            if os.name != "nt":
                self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_redirect_is_never_followed_or_authenticated(self):
        with farm() as (other, forwarded), farm("redirect", other + "/wd/hub/session") as (base, requests):
            code, text = self.cli(environment(base))
            self.assertEqual(code, 1)
            self.assertIn("not confirmed", text)
            self.assertEqual(len(requests), 1)
            self.assertEqual(forwarded, [])

    def test_existing_test_can_use_stock_driver_and_keeps_its_assertion_on_cleanup(self):
        for mode in ("ok", "quit_failure"):
            with self.subTest(mode=mode), farm(mode) as (base, requests):
                marker = AssertionError("Existing test assertion")
                env = {"RDF_URL": base, "RDF_TOKEN": TOKEN}
                with self.assertRaises(example.ExampleError):
                    example.settings(env)
                with self.assertRaises(AssertionError) as raised:
                    with example.remote_session(example.settings(env, require_target=False)) as driver:
                        self.assertIsInstance(driver, example.webdriver.Remote)
                        driver.get("https://authorized.example.test/existing-suite")
                        self.assertEqual(driver.title, "QA")
                        raise marker
                self.assertIs(raised.exception, marker)
                self.assertEqual(sum(r[0] == "DELETE" for r in requests), 1)
                self.assertTrue(all(r[2] == "Bearer " + TOKEN for r in requests))
                if mode == "quit_failure":
                    self.assertIn(example.QUIT_UNCONFIRMED, marker.__notes__)

    def test_ambiguous_creation_has_one_attempt_and_no_blind_quit(self):
        with farm("disconnect") as (base, requests):
            code, text = self.cli(environment(base))
            self.assertEqual(code, 1)
            self.assertIn("inspect owned sessions", text)
            self.assertEqual([(r[0], r[1]) for r in requests], [("POST", "/wd/hub/session")])

    def test_provider_failure_is_sanitized_and_still_quits_once(self):
        with farm("command_failure") as (base, requests):
            code, _ = self.cli(environment(base))
            self.assertEqual(code, 1)
            self.assertEqual(sum(r[0] == "DELETE" for r in requests), 1)

    def test_quit_failure_exits_nonzero_without_claiming_cleanup(self):
        with farm("quit_failure") as (base, requests):
            code, text = self.cli(environment(base))
            self.assertEqual(code, 1)
            self.assertIn("quit was not confirmed", text)
            self.assertNotIn("completed", text)
            self.assertEqual(sum(r[0] == "DELETE" for r in requests), 1)

    def test_socket_timeout_does_not_retry_creation(self):
        original = example.FarmConnection
        def short_timeout(config):
            config.timeout = example.urllib3.Timeout(connect=0.05, read=0.05, total=0.05)
            return original(config)
        with farm("slow") as (base, requests), patch.object(example, "FarmConnection", short_timeout):
            code, _ = self.cli(environment(base))
            self.assertEqual(code, 1)
            self.assertEqual(len(requests), 1)

    def test_slow_trickled_body_exceeds_budget_without_creation_replay(self):
        original = example.FarmConnection
        def short_timeout(config):
            config.timeout = example.urllib3.Timeout(connect=0.05, read=0.05, total=0.05)
            return original(config)
        with farm("drip") as (base, requests), patch.object(example, "FarmConnection", short_timeout):
            started = time.monotonic()
            code, _ = self.cli(environment(base))
            self.assertEqual(code, 1)
            self.assertLess(time.monotonic() - started, 0.5)
            self.assertEqual(len(requests), 1)

    def test_validation_rejects_plaintext_aliases_credentials_and_unsafe_output(self):
        for base in ("http://127.1", "http://2130706433", "http://example.test", "https://user:pass@example.test", "https://@example.test", "https://example.test/api", "https://example.test/#secret", "http://127.0.0.1:0"):
            with self.subTest(base=base), self.assertRaises(example.ExampleError):
                example.settings(environment(base))
        for output in ("../secret.png", "C:/secret.png", "/tmp/secret.png"):
            with self.subTest(output=output), self.assertRaises(example.ExampleError):
                example.settings(environment("https://example.test", SCREENSHOT_PATH=output))

    def test_existing_screenshot_is_not_replaced_and_quit_runs(self):
        with tempfile.TemporaryDirectory() as tmp, farm() as (base, requests):
            output = Path(tmp) / "result.png"
            output.write_bytes(b"existing")
            config = example.Settings(**{**example.settings(environment(base)).__dict__, "screenshot": "result.png"})
            with patch.object(example.Path, "cwd", return_value=Path(tmp)), self.assertRaises(example.ExampleError):
                example.run(config)
            self.assertEqual(output.read_bytes(), b"existing")
            self.assertEqual(sum(r[0] == "DELETE" for r in requests), 1)

    def test_screenshot_symlink_or_junction_parent_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "root"
            outside = Path(tmp) / "outside"
            root.mkdir()
            outside.mkdir()
            try:
                (root / "linked").symlink_to(outside, target_is_directory=True)
            except OSError:
                if os.name != "nt":
                    raise
                subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(root / "linked"), str(outside)],
                    check=True, timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            with patch.object(example.Path, "cwd", return_value=root), self.assertRaises(example.ExampleError):
                example.save_screenshot("linked/result.png", PNG)
            self.assertFalse((outside / "result.png").exists())

    def test_tls_trust_is_required_and_custom_ca_works(self):
        candidates = [shutil.which("openssl"), os.environ.get("TEST_OPENSSL"),
                      "C:/Program Files/Git/usr/bin/openssl.exe", "C:/Program Files/OpenSSL-Win64/bin/openssl.exe"]
        openssl = next((p for p in candidates if p and Path(p).is_file()), None)
        if not openssl:
            self.skipTest("openssl is required for the local TLS certificate fixture")
        with tempfile.TemporaryDirectory() as tmp:
            certs = []
            for name in ("server", "other"):
                cert, key = str(Path(tmp) / (name + ".pem")), str(Path(tmp) / (name + ".key"))
                subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", cert],
                    check=True, timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                certs.append((cert, key))
            with farm(tls=certs[0]) as (base, requests):
                code, _ = self.cli(environment(base, RDF_CA_CERTS=certs[1][0]))
                self.assertEqual(code, 1)
                self.assertEqual(requests, [])
                code, _ = self.cli(environment(base, RDF_CA_CERTS=certs[0][0]))
                self.assertEqual(code, 0)
                self.assertTrue(all(r[2] == "Bearer " + TOKEN for r in requests))


if __name__ == "__main__":
    unittest.main()
