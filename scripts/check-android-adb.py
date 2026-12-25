#!/usr/bin/env python3
"""Exercise a new short-lived virtual phone via HTTPS and the owner's selected ADB key."""
import argparse
import http.client
import re
import subprocess
from android_pilot import CheckError, Device, Farm, require


def check(api, args):
    device = Device(api, args.host, args.profile, False, args.timeout)
    try:
        session = device.start()
        current = device.verify(api("GET", device.path))
        require(session == "/api/sessions/" + str(current.get("sessionId")), "Unexpected lease")
        address = current.get("adbAddress") or ""
        host, _, port = address.rpartition(":")
        require(host == args.adb_host and re.fullmatch(r"[a-zA-Z0-9._-]+|\[[a-fA-F0-9:]+\]", host)
                and re.fullmatch(r"[0-9]{1,5}", port) and 1024 <= int(port) <= 65535,
                "No authorized ADB port for the expected broker")
        print("adb connect", address)

        def adb(*argv):
            result = subprocess.run([args.adb, *argv], timeout=20, capture_output=True, check=True, text=True)
            return result.stdout.strip()

        try:
            adb("connect", address)
            require(adb("-s", address, "get-state") == "device", "ADB not connected")
            require(adb("-s", address, "shell", "getprop", "sys.boot_completed") == "1", "Android not ready")
            sdk = adb("-s", address, "shell", "getprop", "ro.build.version.sdk")
            require(re.fullmatch(r"[0-9]{1,3}", sdk), "Unexpected API level")
            print("API", sdk)
        finally:
            adb("disconnect", address)
        device.stop()
    finally:
        device.clean_up()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("url", "token-file", "host", "profile", "adb-host"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--ca-file")
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--adb", default="adb")
    args = parser.parse_args()
    try:
        require(30 <= args.timeout <= 3600, "Invalid timeout")
        check(Farm(args.url, args.token_file, args.ca_file), args)
    except CheckError as error:
        parser.exit(1, str(error) + "\n")
    except (OSError, ValueError, http.client.HTTPException, subprocess.SubprocessError) as error:
        parser.exit(1, "Pilot failed: " + type(error).__name__ + "\n")


if __name__ == "__main__":
    main()
