"""Image Kit contract on generated SDK trees, without Android or Docker."""
from importlib.util import module_from_spec, spec_from_file_location
import os
from pathlib import Path
import random
import tempfile
import unittest
from unittest.mock import patch

from test_secure_ramdisk import cpio_entry

spec = spec_from_file_location("kit", Path(__file__).with_name("import-sdk.py"))
kit = module_from_spec(spec)
spec.loader.exec_module(kit)
DEFAULT = "system-images;android-36.1;google_apis;x86_64"


def fixture(root, package=DEFAULT):
    sdk = root / "android" / "sdk"
    for filename in ["emulator/emulator", "platform-tools/adb"]:
        program = sdk / filename
        program.parent.mkdir(parents=True, exist_ok=True)
        program.write_bytes(b"#!/bin/sh\nexit 91\n")
        program.chmod(0o755)
    image = sdk / Path(*package.split(";"))
    image.mkdir(parents=True)
    (image / "system.img").write_bytes(b"system")
    (image / "ramdisk.img").write_bytes(cpio_entry("init") + cpio_entry(
        "adb_debug.prop", b"ro.adb.secure=0\n") + cpio_entry("TRAILER!!!"))
    return sdk, image


class ImportSdkTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.target = self.root / "target"
        self.sdk, self.image = fixture(self.root / "vendor")

    def run_import(self, package=DEFAULT, directory="/android/sdk"):
        kit.import_sdk(self.root / "vendor", directory, package, self.target)

    def rejected(self, *args):
        with self.assertRaises((ValueError, OSError)):
            self.run_import(*args)
        self.assertFalse(self.target.exists())
        self.assertFalse(list(self.root.glob(".rdf-import-*")))

    def test_selects_one_package_enforces_auth_and_never_mutates_the_source(self):
        rng = random.Random(12770)
        for i in range(24):
            package = "system-images;android-{};{};{}".format(
                rng.choice(["21", "34-ext10", "36.1", "37.0"]),
                rng.choice(["google_apis", "google_apis_playstore", "android-tv", "default"]),
                rng.choice(["x86_64", "x86", "arm64-v8a"]))
            with self.subTest(package=package), tempfile.TemporaryDirectory() as home:
                root = Path(home)
                sdk, image = fixture(root, package)
                original = (image / "ramdisk.img").read_bytes()
                if i % 2:
                    (image / "system.img").rename(image / "system.img.qcow2")
                (sdk / "adbkey").write_bytes(b"private")
                (sdk / "system-images/other").mkdir()
                (root / "home").mkdir()
                (root / "home/settings").write_bytes(b"private")
                for name in ("first", "second"):
                    target = root / name
                    kit.import_sdk(root, "/android/sdk", package, target)
                    self.assertEqual({p.name for p in target.iterdir()},
                                     {"emulator", "platform-tools", "system-images"})
                    self.assertFalse((target / "system-images/other").exists())
                    secured = (target / image.relative_to(sdk) / "ramdisk.img").read_bytes()
                    self.assertIn(b"ro.adb.secure=1\n", secured)
                    self.assertNotIn(b"ro.adb.secure=0", secured)
                    self.assertEqual(kit._ramdisk.secure_ramdisk(original), secured)
                    self.assertEqual((image / "ramdisk.img").read_bytes(), original)
                    with self.assertRaises(ValueError):
                        kit.import_sdk(root, "/android/sdk", package, target)
                    self.assertEqual((target / image.relative_to(sdk) / "ramdisk.img").read_bytes(), secured)

    def test_invalid_packages_and_paths(self):
        for part in ["", "/", "../other", "/android/../sdk", "//android/sdk", "/android/./sdk",
                     "/android//sdk", "/android/sdk/", "/android/sdk\n", "/android/$USER"]:
            with self.subTest(directory=part):
                self.rejected(DEFAULT, part)
        rng = random.Random(2205)
        for part in ["", ".", "..", "a/b", "a;b", "a\\b", "*", "$FOO", "%2e%2e", "xr", "\n"]:
            for index in rng.sample(range(4), 4):
                parts = DEFAULT.split(";")
                parts[index] = part
                self.rejected(";".join(parts))
        for package in ["", DEFAULT + "\n", DEFAULT.replace("36.1", "20"),
                        DEFAULT.replace("36.1", "35"), DEFAULT + ";extra"]:
            self.rejected(package)

    def test_incomplete_corrupt_and_private_files(self):
        for path in [self.sdk / "platform-tools/adb", self.sdk / "emulator/emulator",
                     self.image / "system.img", self.image / "ramdisk.img"]:
            original = path.read_bytes()
            path.write_bytes(b"")
            self.rejected()
            path.write_bytes(original)
        for name in ("adbkey", "adbkey.pub", "userdata-qemu.img", ".android", "phone.avd"):
            path = self.image / name
            path.write_bytes(b"private")
            self.rejected()
            path.unlink()
        (self.image / "ramdisk.img").write_bytes(b"unsupported")
        self.rejected()

    def test_incomplete_walk_is_a_failure(self):
        actual = os.scandir

        def unavailable(path):
            if not isinstance(path, int) and Path(path) == self.sdk / "platform-tools":
                raise PermissionError("cannot read SDK")
            return actual(path)

        with patch.object(kit.os, "scandir", side_effect=unavailable):
            self.rejected()
        self.run_import()

    def test_out_of_disk_cleans_stage_and_retry_succeeds(self):
        with patch.object(kit.shutil, "copyfile", side_effect=OSError("no space")):
            self.rejected()
        self.run_import()
        self.assertTrue((self.target / "platform-tools/adb").is_file())

    @unittest.skipIf(os.name == "nt", "Linux SDK file semantics")
    def test_links_executables_and_special_files(self):
        binary = self.sdk / "emulator/emulator"
        binary.chmod(0o644)
        self.rejected()
        binary.chmod(0o4755)
        link = self.sdk / "emulator/lib"
        for invalid in ("../platform-tools/adb", "../emulator/emulator", "/etc/passwd", "missing", "lib"):
            link.symlink_to(invalid)
            self.rejected()
            link.unlink()
        subdir = link.parent / "lib64"
        subdir.mkdir()
        (subdir / "internal").symlink_to("../emulator")
        link.symlink_to("lib64/internal")
        os.mkfifo(self.image / "fifo")
        self.rejected()
        (self.image / "fifo").unlink()
        actual = self.image.with_name("relocated")
        self.image.rename(actual)
        self.image.symlink_to(actual.name)
        self.rejected()
        self.image.unlink()
        actual.rename(self.image)
        self.run_import()
        self.assertTrue((self.target / "emulator/lib").is_symlink())
        self.assertEqual((self.target / "emulator/lib").read_bytes(), binary.read_bytes())
        self.assertEqual((self.target / "emulator/emulator").stat().st_mode & 0o7777, 0o755)
