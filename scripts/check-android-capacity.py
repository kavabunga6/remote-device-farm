#!/usr/bin/env python3
"""Measure one bounded Android load step on an isolated test node."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import http.client
import json
import math
import re
import time

from android_pilot import CheckError, Device, Farm, require, shell


def distribution(values):
    ordered = sorted(value for value in values if value is not None)
    if not ordered:
        return {"n": 0, "p50": None, "p95": None}
    return {"n": len(ordered), **{
        "p" + str(p): round(ordered[math.ceil(p * len(ordered) / 100) - 1], 3)
        for p in (50, 95)}}


def node(api, host, count, occupied):
    matches = [row for row in api("GET", "/api/hosts")["hosts"] if row["id"] == host]
    require(len(matches) == 1, "Node must be visible and unique")
    row = matches[0]
    require(row.get("status") == "online" and not row.get("disabled") and not row.get("policyPending")
            and row.get("slots", 0) >= count and row.get("usedSlots") == occupied,
            "Node is unavailable, has insufficient slots or unexpected occupants")
    fields = ("cpuUsagePercent", "memoryAvailableMb", "memoryTotalMb", "diskFreeGb")
    metrics = row.get("metrics") or {}
    return {"usedSlots": occupied, "slots": row["slots"], **{
        key: metrics.get(key) if type(metrics.get(key)) in (int, float) and math.isfinite(metrics[key])
        else None for key in fields}}


@dataclass
class Trial:
    profile: str
    device: Device = None
    session: str = None
    claim: str = None
    sdk: str = None
    running: float = None
    boot: float = None
    cleanup: float = None
    probes: int = 0
    failure: str = None

    def start(self, api, host, timeout):
        try:
            # Save the issued request even if waiting for running times out.
            def scoped_api(method, path, *args):
                row = api(method, path, *args)
                if method == "POST" and path.endswith("/start"):
                    self.claim = self.device.verify(row).get("requestId")
                if method == "GET" and path == self.device.path and row.get("state") != "off":
                    require(self.claim and row.get("requestId") == self.claim, "Device request changed")
                return row

            self.device = Device(scoped_api, host, self.profile, False, timeout)
            begin = time.monotonic()
            self.session = self.device.start()
            self.running = time.monotonic() - begin
        except Exception as error:
            self.failure = "launch/" + type(error).__name__
            return
        self.probe(api, begin)

    def probe(self, api, begin=None):
        self.probes += 1
        try:
            require(shell(api, self.session, "getprop", "sys.boot_completed") == "1", "Android not ready")
            if begin is not None:
                self.boot = time.monotonic() - begin
                sdk = shell(api, self.session, "getprop", "ro.build.version.sdk")
                require(re.fullmatch(r"[0-9]{1,3}", sdk), "Invalid SDK")
                self.sdk = sdk
        except Exception as error:
            self.failure = "adb/" + type(error).__name__

    def release(self):
        if self.device is None:
            return
        begin = time.monotonic()
        try:
            self.device.clean_up()
            self.cleanup = time.monotonic() - begin
        except Exception:
            # Keep the canonical device ID for operator recovery. Never retry by profile or host.
            return


def summary(trials):
    return {
        "attempts": len(trials),
        "runningSeconds": distribution(t.running for t in trials),
        "bootReadySeconds": distribution(t.boot for t in trials),
        "cleanupSeconds": distribution(t.cleanup for t in trials),
        "launchErrors": sum(bool(t.failure and t.failure.startswith("launch/")) for t in trials),
        "adbChecks": sum(t.probes for t in trials),
        "adbErrors": sum(bool(t.failure and t.failure.startswith("adb/")) for t in trials),
        "cleanupPending": [t.device.id for t in trials if t.device and t.cleanup is None],
    }


def run(api, host, profiles, count, parallel=2, hold=60, timeout=600):
    require(host and len(profiles) == len(set(profiles)) == 2 and all(profiles), "Specify a node and two profiles")
    require(2 <= count <= 128 and 1 <= parallel <= 3 and 10 <= hold <= 3600 and 30 <= timeout <= 1800,
            "Invalid load, parallelism, hold time or timeout")
    samples = [node(api, host, count, 0)]
    trials = []
    error = None
    held = 0
    with ThreadPoolExecutor(max_workers=parallel) as workers:
        try:
            while len(trials) < count:
                queue = api("GET", "/api/queue")
                require(queue["entries"] == [] and parallel <= min(3, queue["maxEntries"]),
                        "The dedicated test account must have an empty queue")
                wave = [Trial(profiles[i % 2]) for i in range(len(trials), min(count, len(trials) + parallel))]
                trials.extend(wave)
                list(workers.map(lambda trial: trial.start(api, host, timeout), wave))
                require(not any(t.failure for t in wave), "A launch or ADB readiness check failed")
                samples.append(node(api, host, count, len(trials)))
            require(len({t.session for t in trials}) == count, "Session ID reused")
            versions = [{t.sdk for t in trials if t.profile == profile} for profile in profiles]
            require(all(len(sdk) == 1 for sdk in versions) and versions[0] != versions[1],
                    "Expected two distinct, stable Android API levels")
            begin = time.monotonic()
            while held < hold:
                time.sleep(min(10, hold - held))
                list(workers.map(lambda trial: trial.probe(api), trials))
                require(not any(t.failure for t in trials), "ADB failed under concurrent load")
                samples.append(node(api, host, count, count))
                held = time.monotonic() - begin
        except (Exception, KeyboardInterrupt) as exc:
            error = str(exc) if isinstance(exc, CheckError) else type(exc).__name__
        finally:
            # On interruption, wait for the in-flight starts before reading the created device IDs.
            workers.shutdown(wait=True)
            with ThreadPoolExecutor(max_workers=parallel) as cleanup:
                list(cleanup.map(Trial.release, trials))
    try:
        samples.append(node(api, host, count, 0))
    except Exception:
        error = error or "Node release not confirmed"
    totals = summary(trials)
    return dict(passed=not error and not totals["cleanupPending"] and len(trials) == count,
                error=error, target=count, heldSeconds=round(held, 3), totals=totals, hostSamples=samples,
                profiles=[dict(profile=p, sdk=sorted({t.sdk for t in trials if t.profile == p and t.sdk}),
                               **summary([t for t in trials if t.profile == p])) for p in profiles])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("url", "token-file", "host"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--ca-file")
    parser.add_argument("--profiles", nargs=2, required=True)
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--parallel", type=int, default=2)
    parser.add_argument("--hold", type=int, default=60)
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--isolated-test-node", action="store_true", required=True)
    args = parser.parse_args()
    try:
        result = run(Farm(args.url, args.token_file, args.ca_file), args.host, args.profiles,
                     args.count, args.parallel, args.hold, args.timeout)
        print(json.dumps(result, allow_nan=False))
        return 0 if result["passed"] else 1
    except CheckError as error:
        parser.exit(1, str(error) + "\n")
    except (OSError, ValueError, http.client.HTTPException, KeyError, TypeError) as error:
        parser.exit(1, "Request or configuration failed: " + type(error).__name__ + "\n")


if __name__ == "__main__":
    raise SystemExit(main())
