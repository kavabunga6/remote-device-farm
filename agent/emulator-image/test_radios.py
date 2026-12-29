"""Exercise the radio options with Bash and synthetic data only. No Android process."""
import os
from pathlib import Path
import random
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
BASH = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else shutil.which("bash")

HARNESS = r"""
set -Eeuo pipefail
fail() { exit 64; }
source "$HELPER"
while IFS='|' read -r kind port bt line; do
  unset RDF_RADIO_ADB_PORT RDF_RADIO_BT RDF_RADIO_PHONE
  [[ $port == absent ]] || RDF_RADIO_ADB_PORT=$port
  [[ $bt == absent ]] || RDF_RADIO_BT=$bt
  [[ $line == absent ]] || RDF_RADIO_PHONE=$line
  (
    configure_radios "$kind"
    printf '%s|%s|%s\n' "$adb_loopback_port" "${radio_args[*]}" "$radio_binding"
  ) || { [[ $? == 64 ]] || exit 65; echo rejected; }
done
"""


@unittest.skipUnless(BASH and Path(BASH).exists(), "Bash is required")
class RadioTest(unittest.TestCase):
    def test_only_the_farm_serial_becomes_a_boot_property(self):
        rng = random.Random(159503)
        flags = "-adb-path /bin/false -http-proxy http://192.0.2.1:3128 -dns-server 192.0.2.1"
        rows = [flags]
        expected = ["|" + flags]
        for _ in range(32):
            serial = f"RDF{rng.getrandbits(64):016X}"
            rows.append(f"-android-serialno {serial} {flags}")
            expected.append(f"-append-userspace-opt androidboot.serialno={serial}|{flags}")
        for invalid in ["", "RDF", "untrusted", serial.lower(), serial + "F", serial + ";touch",
                        serial + " --android-serialno=duplicate", serial + " -android_serialno more",
                        serial + " -append-userspace-opt androidboot.other=value"]:
            rows.append("-android-serialno " + invalid)
            expected.append("rejected")
        harness = r"""
set -Eeuo pipefail
fail() { exit 64; }
source "$HELPER"
while read -r -a extra; do
  original="${extra[*]}"
  (configure_serial; [[ "${extra[*]}" == "$original" ]] || exit 65
   printf '%s|%s\n' "${serial_args[*]}" "${launch_extra[*]}") ||
    { [[ $? == 64 ]] || exit 65; echo rejected; }
done
"""
        env = dict(os.environ, HELPER=(HERE / "rdf-radios.sh").as_posix())
        proc = subprocess.run([BASH, "-c", harness], env=env, input=("\n".join(rows) + "\n").encode(),
                              capture_output=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.decode().splitlines(), expected)

    def test_bounds_and_malformed_inputs(self):
        rng = random.Random(159502)
        rows = []
        expected = []

        def case(kind, port, mac, line, valid):
            rows.append(f"{kind}|{port}|{mac}|{line}\n")
            args = f"-phone-number {line}" if kind == "phone" and line != "absent" else ""
            expected.append((str(port), args) if valid else None)

        mac, line = "06:10:20:30:40:50", "15555210000"
        for port in [20001, 32767] + [rng.randrange(20001, 32768, 2) for _ in range(32)]:
            case("phone", port, mac, line, True)
        for kind in ["wear", "tv", "tablet", "automotive", "desktop"]:
            case(kind, 20001, mac, "absent", True)
            case(kind, 20001, mac, line, False)
        for bad in ["absent", "", "020001", "5555", "5557", "8555", "19999", "32768", "32769",
                    "20001 -port 1", "20001;touch bad", "1[$(touch bad)]", "99999999999999999999",
                    *[rng.randrange(20000, 32768, 2) for _ in range(32)]]:
            case("phone", bad, mac, line, False)
        for bad in ["absent", "", "01:00:00:00:00:00", mac + " ", mac + ";touch bad", mac[:-1]]:
            case("phone", 20001, bad, line, False)
        for bad in ["absent", "", "1555521999", "155552199999", "1555521-123", "12345678901", line + " -qemu"]:
            case("phone", 20001, mac, bad, False)
        rows.append("phone|absent|absent|absent\n")
        with tempfile.TemporaryDirectory() as root:
            env = dict(os.environ, HELPER=(HERE / "rdf-radios.sh").as_posix())
            proc = subprocess.run([BASH, "-c", HARNESS], cwd=root, env=env, input="".join(rows).encode(),
                                  capture_output=True, timeout=30)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(list(Path(root).iterdir()), [])
        output = proc.stdout.decode().splitlines()
        self.assertEqual(len(output), len(rows))
        self.assertEqual(output.pop(), "5557||")
        for row, want, actual in zip(rows, expected, output):
            if want is None:
                self.assertEqual(actual, "rejected", row)
            else:
                port, args, binding = actual.split("|")
                self.assertEqual((port, args), want, row)
                self.assertRegex(binding, r"^ radios-v1:[0-9a-f]{64}$")
