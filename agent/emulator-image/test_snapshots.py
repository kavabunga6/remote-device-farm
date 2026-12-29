"""Exercise the actual AVD snapshot policy with mock SDK and shutdown commands only."""
import itertools
import os
from pathlib import Path
import random
import shlex
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
BASH = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else shutil.which("bash")

HARNESS = r"""
set -Eeuo pipefail
fail() { echo "$*" >&2; exit 64; }
source "$HELPER"
snapshot_readonly="$PWD/blocked"
persistent_dir="$PWD/device" AVD_HOME="$PWD/device/avd"
RDF_PERSISTENCE=avd-v1 RDF_REQUIRE_EXISTING=1
avd_layout='image phone 1080x2400@420 8192 0 4096 4' key=VALID gpu=off
extra=(-adb-path /bin/false)
EMULATOR=mock-only emulator_args=(-avd rdf -no-window -gpu host)
avd="$AVD_HOME/rdf.avd"
manual_dir="$avd/snapshots/rdf_golden"
quick_dir="$avd/snapshots/default_boot"
mkdir -p "$avd"
printf 'unrelated=yes\nfastboot.forceColdBoot=yes\n' > "$avd/config.ini"
printf 'unchanged' > "$avd/userdata-qemu.img"

# No executable or remote device. Fail if the exact SDK probe contract changes.
timeout() {
  [[ "$*" == "--kill-after=2s 15s mock-only -avd rdf -no-window -gpu host -read-only -no-snapshot-save -check-snapshot-loadable rdf_golden" ]] || return 88
  echo "${response-Loadable}"
  return "${probe_rc-0}"
}
sync() { [[ "$*" == "-f $persistent_dir" || "$*" == "-f /rdf-data" ]]; }
kill() {
  [[ "$*" == '-TERM 42' ]] || return 89
  if [[ "$finish" != skipped ]]; then
    mkdir -p "$quick_dir"
    printf 'version %s\n' "$seq" > "$quick_dir/snapshot.pb"
    echo ram > "$quick_dir/ram.bin"
    echo textures > "$quick_dir/textures.bin"
  fi
}
wait() { [[ "$*" == 42 && "$finish" != failed ]]; }

boot() {
  RDF_QUICK_BOOT=$1 RDF_SNAPSHOTS=$2 RDF_SNAPSHOT=$3
  parse_snapshot_options
  prepare_snapshots
  [[ "${boot_args[*]}" == "$4" ]] || fail "expected $4, got ${boot_args[*]}"
  [[ "$(<"$avd/userdata-qemu.img")" == unchanged ]]
}
"""


@unittest.skipUnless(BASH and Path(BASH).exists(), "Bash is required")
class SnapshotPolicyTest(unittest.TestCase):
    def script(self, commands):
        with tempfile.TemporaryDirectory(prefix="rdf-snapshots-") as root:
            env = dict(os.environ, HELPER=(HERE / "rdf-snapshots.sh").as_posix(),
                       RADIO_HELPER=(HERE / "rdf-radios.sh").as_posix())
            result = subprocess.run([BASH, "-s"], cwd=root, env=env, input=(HARNESS + commands + "\n").encode(),
                                    capture_output=True, timeout=60)
            self.assertEqual(result.returncode, 0, (result.stdout + result.stderr).decode(errors="replace"))

    def test_quick_boot_rejects_dirty_or_incomplete_state(self):
        self.script(r"""
unset ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL
boot 0 0 '' -no-snapshot
[[ -z "${ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL:-}" ]]
boot 1 0 '' -no-snapshot-load
[[ "$ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL" == 105 ]]
mkdir -p "$quick_dir"
echo mapped > "$quick_dir/ram.img"
for file in snapshot.pb ram.bin textures.bin; do
  : > "$quick_dir/$file"
  if quick_receipt >/dev/null; then fail "accepted incomplete state"; fi
  echo complete > "$quick_dir/$file"
done
quick_receipt >/dev/null
touch "$quick_dir/ram.img.dirty"
if quick_receipt >/dev/null; then fail "accepted a dirty mapped file"; fi
""")

    def test_launcher_wires_snapshot_flags_and_publishes_only_after_clean_stop(self):
        launcher = (HERE / "rdf-emulator.sh").read_text(encoding="utf-8")
        args = launcher[launcher.index("emulator_args=("):launcher.index("# The gate remains")]
        # Exercise only the argument array and cleanup function. The binary
        # itself and the rest of the entrypoint are never executed.
        invocation = next(line for line in launcher.splitlines() if line.startswith('env "${emulator_env[@]}" "$EMULATOR" '))
        self.assertEqual(invocation, 'env "${emulator_env[@]}" "$EMULATOR" "${emulator_args[@]}" "${boot_args[@]}" &')
        cleanup = launcher[launcher.index("cleanup() {"):launcher.index("trap cleanup EXIT")]
        self.script(cleanup + r"""
pids=() xorg_pid='' emulator_pid=42 requested_stop=1
gpu_mode=host ram=4096 cores=4 data=8192 sd_args=()
source "$RADIO_HELPER"
extra=(-android-serialno RDF0123456789ABCDEF -adb-path /bin/false)
RDF_RADIO_ADB_PORT=20001 RDF_RADIO_BT=06:12:34:56:78:9A RDF_RADIO_PHONE=15555210001
configure_serial
configure_radios phone
avd_layout+="$radio_binding"
RDF_QUICK_BOOT=1 RDF_SNAPSHOTS=0 RDF_SNAPSHOT="" RDF_REQUIRE_EXISTING=0
parse_snapshot_options
""" + args + r"""
[[ " ${emulator_args[*]} " == *' -ports 5556,20001 '* ]]
[[ " ${emulator_args[*]} " == *' -phone-number 15555210001 '* ]]
[[ " ${emulator_args[*]} " == *' -append-userspace-opt androidboot.serialno=RDF0123456789ABCDEF '* ]]
[[ " ${emulator_args[*]} " != *' -android-serialno '* ]]
[[ " ${emulator_args[*]} " != *' -no-snapshot '* && "${boot_args[*]}" == '-no-snapshot-load' ]]
seq=1 finish=save
(cleanup)
[[ -s "$quick_marker" ]]
RDF_REQUIRE_EXISTING=1
boot 1 0 '' ''
seq=2
(requested_stop=0; cleanup)
[[ ! -e "$quick_marker" ]]
boot 1 0 '' -no-snapshot-load
seq=3
(sync() { return 1; }; set +e; cleanup; true)
[[ ! -e "$quick_marker" ]]
""")

    def test_bad_options_rejected_before_touching_avd(self):
        cases = []
        for quick, manual, existing, name in itertools.product(
                ["0", "1", "2"], ["0", "1", "yes"], ["0", "1"], ["", "valid"]):
            if quick in ("0", "1") and manual in ("0", "1") and (
                    not name or (quick == "0" and manual == "1" and existing == "1")):
                continue
            cases.append(f"RDF_REQUIRE_EXISTING={existing}; boot {quick} {manual} '{name}' ignore")
        for bad in ["../item", "a/b", "-system", "_name", "a;", "a b", "a.", "a\n", "a" * 33, "app$()", "телефон"]:
            cases.append(f"boot 0 1 {shlex.quote(bad)} ignore")
        for flag in ["-no-snapshot", "-no-snapshot-save", "-no-snapshot-load", "-snapshot",
                     "-force-snapshot-load", "-change-country", "-change-language", "-wipe-data"]:
            cases.append(f"extra=({flag}); boot 1 1 '' ignore")
        cases.append("RDF_PERSISTENCE=''; boot 1 0 '' ignore")
        # A failed assertion in boot() also exits 64. Verify validation itself
        # rejected each case, without reaching preparation or checking flags.
        commands = ["prepare_snapshots() { exit 91; }"]
        for example in cases:
            commands.append(f"rc=0; ({example}) || rc=$?; [[ $rc == 64 ]] || fail 'unexpected status'")
        commands.append('[[ "$(<"$avd/config.ini")" == *forceColdBoot=yes ]]')
        self.script("\n".join(commands))

    def test_quick_boot_receipt_is_single_use_and_bound_to_guest(self):
        rng = random.Random(984917)
        operations = ["save", "save", "crash", "save", "failed", "save", "skipped",
                      "save", "cold", "save", "rotate", "save", "renderer", "save", "tamper",
                      "save", "manual", "save", "missing", "save", "new"]
        sequence = operations + rng.choices(operations, k=18)
        commands = ["RDF_REQUIRE_EXISTING=0"]
        ready = False
        for seq, operation in enumerate(sequence):
            commands.append(f"seq={seq}; finish={operation}")
            if operation in ("rotate", "renderer", "tamper", "missing", "new"):
                commands.append({"rotate": f"key=NEXT{seq}",
                                 "renderer": 'if [[ "$gpu" == off ]]; then gpu=nvidia; else gpu=off; fi',
                                 "tamper": 'if [[ -d "$quick_dir" ]]; then echo old > "$quick_dir/snapshot.pb"; fi',
                                 "missing": 'rm -f -- "$quick_dir/ram.bin"',
                                 "new": "RDF_REQUIRE_EXISTING=0"}[operation])
                ready = False
            if operation == "cold":
                commands.append("boot 0 0 '' -no-snapshot")
            elif operation == "manual":
                commands.append("boot 0 1 '' '-no-snapshot-load -no-snapshot-save'")
            else:
                flags = "" if ready else "-no-snapshot-load"
                commands.append(f"boot 1 0 '' '{flags}'")
            commands.append('[[ ! -e "$quick_marker" ]]; RDF_REQUIRE_EXISTING=1')
            if operation not in ("manual", "cold", "crash"):
                commands.append("stop_quick_boot 42")
            ready = operation not in ("crash", "manual", "cold", "skipped", "failed")
            commands.append('[[ -f "$quick_marker" ]]' if ready else '[[ ! -e "$quick_marker" ]]')
        self.script("\n".join(commands))

    def test_named_snapshot_requires_compatible_files_and_positive_sdk_probe(self):
        self.script(r"""
(boot 0 1 golden '-snapshot rdf_golden -force-snapshot-load -no-snapshot-save') && exit 81
[[ ! -e "$persistent_dir/.manual-binding" ]]
boot 1 1 '' -no-snapshot-load
[[ "$(<"$avd/config.ini")" == $'unrelated=yes\nfastboot.forceColdBoot=no' ]]
reject() {
  local flags='-snapshot rdf_golden -force-snapshot-load -no-snapshot-save'
  if (boot 0 1 golden "$flags"); then fail "unexpected named boot"; fi
}
reject
mkdir -p "$manual_dir"
echo metadata > "$manual_dir/snapshot.pb"
reject
echo ram > "$manual_dir/ram.img"
reject
rm -- "$manual_dir/ram.img"
touch "$manual_dir/ram.bin"
reject
echo ram > "$manual_dir/ram.bin"
reject
echo textures > "$manual_dir/textures.bin"
response='Not loadable' reject
response='unknown' reject
probe_rc=1 reject
key=OTHER reject
gpu=dri reject
boot 0 1 golden '-snapshot rdf_golden -force-snapshot-load -no-snapshot-save'
[[ "$(<"$manual_dir/snapshot.pb")" == metadata ]]
[[ ! -e "$quick_marker" ]]
boot 0 0 '' -no-snapshot
rm -- "$persistent_dir/.manual-binding"
reject
boot 0 1 '' '-no-snapshot-load -no-snapshot-save'
[[ -f "$snapshot_readonly" && ! -e "$persistent_dir/.manual-binding" ]]
rm -- "$snapshot_readonly" "$manual_dir/ram.bin" "$manual_dir/textures.bin" "$manual_dir/snapshot.pb"
rmdir "$manual_dir"
key=OTHER boot 0 1 '' '-no-snapshot-load -no-snapshot-save'
[[ ! -e "$snapshot_readonly" && -s "$persistent_dir/.manual-binding" ]]
""")
