# Python Selenium with remote Chrome

This example uses the official Selenium **4.54.0** Python `webdriver.Remote`,
`ClientConfig` and `AuthType.BEARER`. The farm allocates a browser through the
standard `/wd/hub/session` entry. It does not launch a local browser, driver or
Selenium Manager.

## Existing pytest suites

Keep the test bodies and replace their driver fixture. For example, put this in
`conftest.py` when running pytest from the repository root:

```python
import pytest
from examples.browser.python.remote_chrome import remote_session, settings

@pytest.fixture
def driver():
    with remote_session(settings(require_target=False)) as browser:
        yield browser
```

The fixture needs `RDF_URL`, `RDF_TOKEN` and optionally `RDF_CA_CERTS` and the
selectors below. It yields the stock Selenium driver; existing tests navigate
their own URLs, so `TEST_URL` is not required for this fixture. The CLI demo below
still requires `TEST_URL`. The helper does not install pytest or a pytest plugin.
Caller assertion/skip exceptions remain unchanged. A simultaneous failed quit
adds a static cleanup note to the original exception; a failed quit by itself
raises an error. Caller test reports remain under the test suite's control;
the CLI additionally suppresses arbitrary provider exception text.

## CLI demo

Use Python **3.12+**. Create an isolated environment and install the hash-pinned dependencies
from this directory. From the repository root:

```sh
python3 -m venv .venv-rdf-browser
.venv-rdf-browser/bin/python -m pip install --require-hashes -r examples/browser/python/requirements.txt
export RDF_URL='https://farm.example.com'
export TEST_URL='https://your-authorized-test.example.com'
# Inject RDF_TOKEN from the CI secret store or a protected environment.
# For the farm's private CA:
# export RDF_CA_CERTS='/etc/company/farm-ca.pem'
.venv-rdf-browser/bin/python examples/browser/python/remote_chrome.py
```

On Windows, use the environment's `Scripts/python.exe`. `RDF_URL` is the root
service URL, without `/api`, `/wd/hub`, credentials, query or fragment. HTTPS is
required outside exact `localhost`, `127.0.0.1` and `[::1]`; aliases such as
`127.1` are rejected. Certificate and hostname verification remain enabled.
The client uses a direct connection rather than ambient HTTP proxy settings.

Optional settings are `BROWSER_VERSION` (exact configured version), paired
`RDF_HOST_ID` / `RDF_DEVICE_ID`, `TEST_TITLE` (exact assertion), `TEST_SELECTOR`
(CSS lookup) and `SCREENSHOT_PATH` (new relative `.png` file). Existing artifact
parents must be trusted. The client rejects existing symlink/junction parents and
never creates directories; concurrent parent replacement is not sandboxed.
Files use exclusive creation and POSIX mode `0600`; Windows permissions
follow the containing directory's ACL. Screenshots may contain sensitive content.

Only Chrome-compatible W3C capabilities are used. A `chrome` request can select
the farm's configured Chromium fallback; this does not provision Google Chrome.
Do not pass `moon:options`, browser arguments, binary paths or other vendor launch
settings. See [browser sessions](../../../docs/guides/browser-sessions.md) for the
supported capabilities and `rdf:options`.

Selenium's native urllib3 transport sends bearer authentication on every command.
A small per-connection pool wrapper rejects redirects before Selenium's manual
redirect handling and disables automatic retries. Identity-encoded responses are
capped at 6 MiB; compressed responses are rejected. Incremental native `read1`
calls check a monotonic response budget, including after the final read.
Connect timeout is 10 seconds; socket read/total settings are 150 seconds during
creation and 30 seconds for subsequent commands and the single `quit()` attempt.
A pending native read can consume one socket timeout before the budget check;
socket/header framing and the complete test still need a separate bounded CI job
timeout. Provider exception text is not printed.

A confirmed session receives `quit()` in `finally`, including after a failed
assertion or a catchable interruption. Successful standard quit releases its
allocation. Failed quit or unconfirmed creation exits nonzero and asks the operator
to inspect owned sessions. Creation is never replayed after an ambiguous response.
Lease expiry and server cleanup remain the fallback after abrupt process loss;
cleanup is not guaranteed after `SIGKILL` or a disconnected runner.

The local checks use real HTTP/TLS and the installed stock Python client against
a modeled worker. OpenSSL generates disposable TLS fixtures; that test is skipped
when OpenSSL is unavailable (or provide `TEST_OPENSSL`). Run:

```sh
.venv-rdf-browser/bin/python -m unittest discover -s examples/browser/python -p 'test_*.py' -v
```

A separate isolated Linux VM check used this public helper unchanged with stock
Selenium 4.54.0 and Chromium 156.0.8078.114 through certificate-verified HTTPS
`/wd/hub`. It verified a trusted fixture's DOM, title, text input and PNG, then
confirmed `quit()` removed the worker/network and returned the slot. This is
Chrome-compatible Chromium, not an actual Google Chrome or Chrome for Testing
acceptance. See the [verification matrix](../../../docs/verification.md).

**Not tested:** the intended physical host, actual Google Chrome and Chrome for
Testing, other browsers, manual UI/WebCodecs playback, sustained load, failure
recovery or hostile-tenant safety. This check does not establish full Moon
compatibility. Verify the selected client, worker and host configuration.

## Mobile Safari on iOS

Run `remote_ios_safari.py` with the same virtual environment, bearer token and CA settings. The example creates a form in Safari and checks typing, clicking and reading its output. Set `TEST_URL` only when testing an additional site. To adapt a pytest fixture, use `with remote_session(settings(require_target=False), ios_safari=True) as driver:` and yield the driver. [Simulator setup and first-run checks](../../../docs/deployment/ios-simulator.md)
