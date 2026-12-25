#!/usr/bin/env python3
"""D5 acceptance on two Android versions. Only the devices created by this run are modified."""
import argparse
import http.client
import json
import re
from android_pilot import ApiError, CheckError, DEVICES, Device, Farm, identifier, require, shell


def check_markers(api, session, package, tag, expected):
    packages = shell(api, session, "pm", "list", "packages").splitlines()
    require(any(line.startswith("package:") for line in packages), "Empty package inventory")
    require(("package:" + package in packages) == expected, "Unexpected APK state")
    value = shell(api, session, "settings", "--user", "current", "get", "system", "screen_off_timeout")
    require(re.fullmatch(r"\d+|null", value) and (value == timeout_setting(tag)) == expected,
            "Unexpected Android setting")
    filename = "rdf-" + tag
    names = shell(api, session, "ls", "-1", "/data/local/tmp").splitlines()
    require((filename in names) == expected, "Unexpected control file state")
    if expected:
        require(shell(api, session, "cat", "/data/local/tmp/" + filename) == tag, "Control file content changed")


def timeout_setting(tag):
    return str(90001 + int(tag[:4], 16))


def expect_rejection(device, method, path, body, status, state):
    try:
        device.api(method, path, body)
    except ApiError as error:
        if error.status != status:
            raise
    else:
        raise CheckError(f"{method} {path}: expected HTTP {status}")
    row = device.current()
    require(row.get("state") == state and
            row.get("sessionId") == (device.request_id if state == "running" else None),
            "Rejected request changed the lease")


def exercise(api, host, profile, app_id, package, persistent, cycles, timeout, save_on_stop=False):
    device = Device(api, host, profile, persistent, timeout)
    sessions = set()
    version = None
    try:
        for index in range(cycles + 1):
            previous = device.request_id
            session = device.start(save_on_stop)
            require(session not in sessions, "Session ID reused after stop")
            sessions.add(session)
            release = shell(api, session, "getprop", "ro.build.version.release")
            sdk = shell(api, session, "getprop", "ro.build.version.sdk")
            require(re.fullmatch(r"[A-Za-z0-9._-]{1,40}", release) and re.fullmatch(r"[0-9]{1,3}", sdk),
                    "Invalid Android version")
            current = (release, sdk)
            require(version is None or version == current, "Android version changed after restart")
            version = current
            if save_on_stop and index == 1:
                expect_rejection(device, "POST", device.path + "/stop", {"dataAction": "save"}, 400, "running")
                expect_rejection(device, "POST", device.path + "/stop",
                                 {"dataAction": "discard", "confirmId": device.request_id,
                                  "expectedRequestId": device.request_id}, 400, "running")
                expect_rejection(device, "DELETE", session,
                                 {"dataAction": "discard", "confirmId": previous}, 400, "running")
            expected = 0 < index < cycles if save_on_stop else persistent and index > 0
            check_markers(api, session, package, device.tag, expected)
            if index == 0:
                # The command contains only locally generated hexadecimal digits and a fixed path.
                shell(api, session, f"echo {device.tag} > /data/local/tmp/rdf-{device.tag}")
                shell(api, session, "settings", "--user", "current", "put", "system",
                      "screen_off_timeout", timeout_setting(device.tag))
                result = api("POST", session + "/apps/install", {"appId": app_id})
                require(result.get("ok") is True and result.get("app", {}).get("id") == app_id,
                        "APK installation not confirmed")
                check_markers(api, session, package, device.tag, True)
                shell(api, session, "sync")
            if save_on_stop:
                # The last boot verifies a clean disk after explicitly discarding a saved one.
                action = "save" if index < cycles - 1 else "discard"
                device.stop(action)
                if action == "save":
                    expect_rejection(device, "DELETE", device.path,
                                     {"confirmId": device.id, "expectedRequestId": previous}, 409, "off")
            else:
                device.stop()
    finally:
        device.clean_up()
    return version


def run(api, host, profiles, app_id, package, cycles, timeout, save_on_stop=False):
    require(len(profiles) == 2 and len(set(profiles)) == 2, "Supply two distinct Android profiles")
    require(2 <= cycles <= 20 and 30 <= timeout <= 3600, "Invalid cycle count or timeout")
    identifier(app_id)
    require(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+", package),
            "Invalid APK package name")
    report = []
    versions = set()
    for profile in profiles:
        version = exercise(api, host, profile, app_id, package, not save_on_stop, cycles, timeout, save_on_stop)
        require(version not in versions, "Profiles booted the same Android version")
        versions.add(version)
        if save_on_stop:
            report.append(dict(profile=profile, android=version[0], sdk=version[1],
                               savedRestarts=cycles - 1, cleanRestarts=1, staleConfirmationsRejected=True))
            continue
        clean = exercise(api, host, profile, app_id, package, False, 1, timeout)
        require(version == clean, "Temporary and persistent profiles booted different Android versions")
        report.append(dict(profile=profile, android=version[0], sdk=version[1],
                           persistentRestarts=cycles, temporaryRestarts=1))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("url", "token-file", "host", "app-id", "package"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--ca-file")
    parser.add_argument("--profiles", nargs=2, required=True)
    parser.add_argument("--save-on-stop", action="store_true",
                        help="Exercise explicit save, discard and clean restart on both Android profiles")
    parser.add_argument("--cycles", type=int, default=2)
    parser.add_argument("--timeout", type=int, default=900)
    args = parser.parse_args()
    try:
        api = Farm(args.url, args.token_file, args.ca_file)
        results = run(api, args.host, args.profiles, args.app_id, args.package, args.cycles, args.timeout,
                      args.save_on_stop)
        print(json.dumps({"passed": True, "results": results}))
    except CheckError as error:
        parser.exit(1, str(error) + "\n")
    except (OSError, ValueError, http.client.HTTPException) as error:
        parser.exit(1, "Request or configuration failed: " + type(error).__name__ + "\n")


if __name__ == "__main__":
    main()
