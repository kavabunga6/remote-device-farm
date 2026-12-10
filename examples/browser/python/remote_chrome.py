"""Stock Selenium Remote WebDriver example; no local Chrome or Selenium Manager."""
import logging
from contextlib import contextmanager
import os
import re
import signal
import stat
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import urllib3
from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.common.options import ArgOptions
from selenium.webdriver.common.proxy import Proxy, ProxyType
from selenium.webdriver.remote.client_config import AuthType, ClientConfig
from selenium.webdriver.remote.remote_connection import RemoteConnection


class ExampleError(Exception):
    """Only static, non-provider messages are suitable for CLI output."""


QUIT_UNCONFIRMED = "Driver quit was not confirmed; inspect owned sessions before reusing the resource."


@dataclass(frozen=True)
class Settings:
    base: str
    token: str = field(repr=False)
    target: str
    ca: str | None = None
    version: str | None = None
    title: str | None = None
    selector: str | None = None
    screenshot: str | None = None
    host: str | None = None
    device: str | None = None


def settings(env=os.environ, *, require_target=True):
    base, target, token = (env.get(name, "") for name in ("RDF_URL", "TEST_URL", "RDF_TOKEN"))
    try:
        farm, page = urlsplit(base), urlsplit(target)
        if (not re.fullmatch(r"https?://[^/?#]+/?", base) or farm.username is not None or farm.password is not None
                or not farm.hostname or farm.port == 0 or re.search(r"[\x00-\x20\x7f\\%]", base)):
            raise ValueError()
        loopback = re.fullmatch(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?", farm.netloc, re.I)
        if farm.scheme != "https" and not loopback:
            raise ValueError()
        if (require_target or target) and (page.scheme not in ("http", "https") or not page.hostname
                or page.username is not None or page.password is not None or re.search(r"[\x00-\x20\x7f\\]", target)):
            raise ValueError()
        _ = page.port
    except ValueError:
        raise ExampleError("Set valid RDF_URL and TEST_URL; HTTPS is required outside exact loopback.") from None
    if not re.fullmatch(r"[\x21-\x7e]{1,4096}", token):
        raise ExampleError("Set RDF_TOKEN in the protected environment.")
    host, device, version = (env.get(name) for name in ("RDF_HOST_ID", "RDF_DEVICE_ID", "BROWSER_VERSION"))
    if bool(host) != bool(device) or any(value is not None and not re.fullmatch(r"[^\x00-\x1f\x7f]{1,100}", value)
                                         for value in (host, device, version)):
        raise ExampleError("Set paired resource IDs and an optional exact browser version.")
    output = env.get("SCREENSHOT_PATH")
    if output and (output.startswith(("/", "\\")) or Path(output).is_absolute() or ":" in output or "\0" in output
                   or ".." in re.split(r"[/\\]", output) or Path(output).suffix.lower() != ".png"):
        raise ExampleError("SCREENSHOT_PATH must be a new relative PNG path without parent traversal.")
    if len(env.get("TEST_SELECTOR", "")) > 1024:
        raise ExampleError("TEST_SELECTOR is too long.")
    return Settings(base.rstrip("/"), token, target, env.get("RDF_CA_CERTS"), version,
                    env.get("TEST_TITLE"), env.get("TEST_SELECTOR"), output, host, device)


class _NoReplayPool:
    """Guard Selenium's native urllib3 pool before its manual redirect handling."""
    def __init__(self, pool, connection):
        self.pool, self.connection = pool, connection

    def clear(self):
        self.pool.clear()

    def request(self, method, url, **kwargs):
        owner = self.connection
        parsed, expected = urlsplit(url), urlsplit(owner._client_config.remote_server_addr)
        prefix = expected.path + "/session"
        if ((parsed.scheme, parsed.netloc) != (expected.scheme, expected.netloc) or parsed.query or parsed.fragment
                or not (parsed.path == prefix or parsed.path.startswith(prefix + "/"))
                or not re.fullmatch(r"/[A-Za-z0-9_./-]+", parsed.path) or ".." in parsed.path):
            raise ExampleError("Unexpected WebDriver destination.")
        creating = method == "POST" and parsed.path == prefix
        if creating:
            owner.creation_submitted = True
        deadline = time.monotonic() + kwargs["timeout"].total
        response = self.pool.request(method, url, **kwargs, retries=False, redirect=False, preload_content=False)
        try:
            if creating:
                owner.creation_status = response.status
            if 300 <= response.status < 400:
                raise ExampleError("WebDriver redirects are not permitted.")
            if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                raise ExampleError("Compressed WebDriver responses are not supported.")
            data = bytearray()
            while True:
                if time.monotonic() >= deadline:
                    raise ExampleError("WebDriver response deadline exceeded.")
                part = response.read1(min(65536, 6 * 1024 * 1024 + 1 - len(data)), decode_content=False)
                if time.monotonic() >= deadline:
                    raise ExampleError("WebDriver response deadline exceeded.")
                if not part:
                    break
                data.extend(part)
                if len(data) > 6 * 1024 * 1024:
                    raise ExampleError("WebDriver response is too large.")
            return urllib3.response.HTTPResponse(body=bytes(data), headers=response.headers,
                                                status=response.status, reason=response.reason)
        finally:
            response.close()


class FarmConnection(RemoteConnection):
    def __init__(self, config):
        self.creation_submitted, self.creation_status = False, None
        super().__init__(client_config=config)

    def _get_connection_manager(self):
        return _NoReplayPool(super()._get_connection_manager(), self)


def save_screenshot(output, png):
    relative = Path(output)
    if relative.is_absolute() or output.startswith(("/", "\\")) or ":" in output or ".." in re.split(r"[/\\]", output):
        raise ExampleError("Screenshot path must remain relative.")
    parent = Path.cwd()
    for component in relative.parts[:-1]:
        parent /= component
        if not stat.S_ISDIR(parent.lstat().st_mode) or parent.is_symlink() or parent.is_junction():
            raise ExampleError("Screenshot parent must be an existing regular directory.")
    with open(parent / relative.name, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as target:
        target.write(png)


@contextmanager
def remote_session(config, *, ios_safari=False):
    """Yield the stock driver for existing tests, and attempt one final quit."""
    # Stock transports can log arbitrary remote response text at DEBUG level.
    for name in ("selenium", "urllib3"):
        logging.getLogger(name).setLevel(logging.CRITICAL)
    # A cold iOS simulator may need to boot and compile WebDriverAgent on its first lease.
    startup_seconds = 300 if ios_safari else 120
    client = ClientConfig(remote_server_addr=config.base + "/wd/hub", keep_alive=True,
                          auth_type=AuthType.BEARER, token=config.token, ignore_certificates=False,
                          proxy=Proxy({"proxyType": ProxyType.DIRECT}), ca_certs=config.ca,
                          extra_headers={"Accept-Encoding": "identity"},
                          timeout=urllib3.Timeout(connect=10, read=startup_seconds + 30, total=startup_seconds + 30))
    connection, driver, body_error = FarmConnection(client), None, None
    try:
        options = ArgOptions()
        options.set_capability("browserName", "Safari" if ios_safari else "chrome")
        options.set_capability("platformName", "iOS" if ios_safari else "Linux")
        options.set_capability("rdf:options", {"queueTimeoutMs": startup_seconds * 1000,
                               **({"hostId": config.host, "deviceId": config.device} if config.host else {})})
        if config.version:
            options.set_capability("browserVersion", config.version)
        driver = webdriver.Remote(command_executor=connection, options=options)
        if not driver.session_id:
            raise ExampleError("Session creation was not confirmed; inspect owned sessions before retrying.")
        client.timeout = urllib3.Timeout(connect=10, read=30, total=30)
        yield driver
    except BaseException as error:
        if driver is None:
            unknown = connection.creation_submitted and not (connection.creation_status and 400 <= connection.creation_status < 500)
            error = ExampleError("Session creation was not confirmed; inspect owned sessions before retrying."
                                 if unknown else "Remote session creation failed.")
        body_error = error
        raise error from None
    finally:
        stop_seconds = 130 if ios_safari else 30
        client.timeout = urllib3.Timeout(connect=10, read=stop_seconds, total=stop_seconds)
        cleanup_error = None
        if driver is not None and driver.session_id:
            try:
                driver.quit()
            except BaseException:
                cleanup_error = ExampleError(QUIT_UNCONFIRMED)
        try:
            connection.close()
        except BaseException:
            cleanup_error = cleanup_error or ExampleError("WebDriver transport cleanup failed.")
        if cleanup_error:
            if body_error is not None:
                body_error.add_note(str(cleanup_error))
            else:
                raise cleanup_error from None


def run(config):
    try:
        with remote_session(config) as driver:
            driver.get(config.target)
            if config.title is not None and driver.title != config.title:
                raise ExampleError("Page title assertion failed.")
            if config.selector:
                driver.find_element(By.CSS_SELECTOR, config.selector)
            if config.screenshot:
                png = driver.get_screenshot_as_png()
                if not (8 < len(png) <= 6 * 1024 * 1024 and png[:8] == bytes.fromhex("89504e470d0a1a0a")):
                    raise ExampleError("Invalid screenshot response.")
                save_screenshot(config.screenshot, png)
    except BaseException as error:
        if QUIT_UNCONFIRMED in getattr(error, "__notes__", ()):
            raise ExampleError(QUIT_UNCONFIRMED) from None
        if isinstance(error, ExampleError):
            raise
        raise ExampleError("Python Selenium check failed.") from None


def main():
    def interrupt(*_):
        raise KeyboardInterrupt()
    previous = signal.signal(signal.SIGTERM, interrupt)
    try:
        run(settings())
    except ExampleError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (Exception, KeyboardInterrupt):
        print("Python Selenium check failed.", file=sys.stderr)
        return 1
    finally:
        signal.signal(signal.SIGTERM, previous)
    print("Python Selenium check and driver quit completed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
