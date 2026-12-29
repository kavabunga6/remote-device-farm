"""Run the actual AVD initialization in a temporary volume without Android or Docker."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
BASH = ("C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else shutil.which("bash"))


@unittest.skipUnless(BASH and Path(BASH).exists(), "Bash is required")
class PersistentAvdTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="rdf-avd-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "volume").mkdir()
        (self.root / "emulator").mkdir()
        card_tool = self.root / "emulator/mksdcard"
        card_tool.write_text('#!/bin/bash\nprintf "card-%s" "$1" > "$2"\nexit "$CARD_STATUS"\n', encoding="utf-8")
        card_tool.chmod(0o755)
        self.device = self.root / "volume/device"
        self.data = self.device / "avd/rdf.avd/userdata-qemu.img"
        self.sd = self.device / "sdcard.img"
        self.ini = self.device / "avd/rdf.avd/config.ini"

    def initialize(self, **settings):
        script = (HERE / "rdf-emulator.sh").read_text(encoding="utf-8")
        block = script[script.index("# ---- AVD:"):script.index("# ---- Extra flags:")]
        # Substitute only fixed image paths. Guard against unintentionally targeting the host.
        block = block.replace("/usr/local/lib/rdf-persistent-avd.sh", '"$AVD_HELPER"')
        block = block.replace("prepare_persistent_avd /rdf-data", 'prepare_persistent_avd "$PWD/volume"')
        self.assertNotIn("/rdf-data", block)
        harness = r"""
set -Eeuo pipefail
fail() { echo "$*" >&2; exit 64; }
SDK=$PWD AVD_HOME=$PWD/tmp/avd SDCARD=$PWD/tmp/sdcard.img
width=1080 height=2400 orientation=portrait dpad=no ram=2048 cores=2
abi=x86_64 arch=x86_64 gpu_mode=swiftshader_indirect tag=google_apis device=phone data=2048
source "$RADIO_HELPER"
configure_radios "$device"
rel=system-images/$platform/$tag/$abi
df() { printf 'filesystem\nvolume 0 0 %s\n' "$FREE_KB"; }
if ! command -v flock >/dev/null || [[ "$BUSY" == 1 ]]; then
  flock() { [[ "$BUSY" == 0 ]]; }
fi
"""
        env = dict(os.environ, AVD_HELPER=(HERE / "rdf-persistent-avd.sh").as_posix(), RDF_PERSISTENCE="avd-v1",
                   RADIO_HELPER=(HERE / "rdf-radios.sh").as_posix(),
                   RDF_REQUIRE_EXISTING="0", FREE_KB="3276800", BUSY="0", CARD_STATUS="0",
                   sdcard="128", platform="android-34", density="420")
        env = {k: v for k, v in env.items() if not k.startswith("RDF_RADIO_")}
        env.update(settings)
        return subprocess.run([BASH, "-c", harness + block], cwd=self.root, env=env,
                              capture_output=True, encoding="utf-8", errors="replace", timeout=10)

    def test_published_avd_and_card_survive_restart_and_incompatible_changes(self):
        result = self.initialize()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("device/sdcard.img", self.ini.read_text(encoding="utf-8"))
        self.data.write_bytes(b"apps and settings")
        self.sd.write_bytes(b"test file")
        self.ini.write_bytes(b"updated configuration")
        for options, success in [
            (dict(FREE_KB="1048576", CARD_STATUS="1"), True),
            (dict(FREE_KB="1048575"), False),
            (dict(platform="android-35"), False),
            (dict(density="560"), False),
            (dict(sdcard="0"), False),
            (dict(BUSY="1"), False),
        ]:
            with self.subTest(options=options):
                result = self.initialize(RDF_REQUIRE_EXISTING="1", **options)
                self.assertEqual(result.returncode == 0, success, result.stderr)
                self.assertEqual(self.data.read_bytes(), b"apps and settings")
                self.assertEqual(self.sd.read_bytes(), b"test file")
                self.assertEqual(self.ini.read_bytes(), b"updated configuration")
        self.sd.unlink()
        self.assertNotEqual(self.initialize().returncode, 0)
        self.assertFalse(self.sd.exists())

    def test_no_silent_recreation_and_interrupted_initialization_can_retry(self):
        self.assertNotEqual(self.initialize(RDF_REQUIRE_EXISTING="1").returncode, 0)
        self.assertNotEqual(self.initialize(FREE_KB=str((2048 + 128 + 1024) * 1024 - 1)).returncode, 0)
        self.assertNotEqual(self.initialize(CARD_STATUS="1").returncode, 0)
        self.assertFalse(self.device.exists())
        result = self.initialize()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sd.read_bytes(), b"card-128M")
        self.assertNotEqual(self.initialize(RDF_REQUIRE_EXISTING="1").returncode, 0)

    def test_radio_settings_follow_the_disk_and_do_not_overwrite_netsim_metadata(self):
        opts = dict(RDF_RADIO_ADB_PORT="20001", RDF_RADIO_BT="06:28:07:67:22:AF",
                    RDF_RADIO_PHONE="15555210000", sdcard="0")
        first = self.initialize(**opts)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.data.write_bytes(b"untouched")
        netsim = self.data.with_name("netsim.ini")
        self.assertEqual(netsim.read_text(), "bluetooth.address = AF:22:67:07:28:06\n")
        original = netsim.read_bytes() + b"other.key = preserved\n"
        netsim.write_bytes(original)
        for change in [{}, dict(RDF_RADIO_ADB_PORT="32767"), dict(RDF_RADIO_PHONE="15555219999"),
                       dict(RDF_RADIO_BT="06:28:07:67:22:A0"), None, {}]:
            env = dict(opts, **change) if change is not None else dict(sdcard="0")
            result = self.initialize(RDF_REQUIRE_EXISTING="1", **env)
            self.assertEqual(result.returncode == 0, change == {}, result.stderr)
            self.assertEqual(netsim.read_bytes(), original)
            self.assertEqual(self.data.read_bytes(), b"untouched")

    def test_quick_boot_requires_guest_ram_space_in_addition_to_the_disk(self):
        required = (1024 + 2048 + 128 + 2048) * 1024
        low = self.initialize(quick_boot="1", FREE_KB=str(required - 1))
        self.assertNotEqual(low.returncode, 0)
        self.assertFalse(self.device.exists())
        ready = self.initialize(quick_boot="1", force_cold="no", FREE_KB=str(required))
        self.assertEqual(ready.returncode, 0, ready.stderr)
        self.assertIn("fastboot.forceColdBoot=no", self.ini.read_text(encoding="utf-8"))

    def test_temporary_boot_still_recreates_data_without_touching_a_named_avd(self):
        for _ in range(2):
            result = self.initialize(RDF_PERSISTENCE="", sdcard="0")
            self.assertEqual(result.returncode, 0, result.stderr)
            temporary = self.root / "tmp/avd/rdf.avd/userdata-qemu.img"
            ini = temporary.with_name("config.ini").read_text(encoding="utf-8")
            self.assertIn("fastboot.forceColdBoot=yes", ini)
            self.assertFalse(temporary.exists())
            temporary.write_bytes(b"temporary")
            self.assertFalse(self.device.exists())


if __name__ == "__main__":
    unittest.main()
