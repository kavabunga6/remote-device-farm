import importlib.util
import plistlib
import stat
import subprocess
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

spec = importlib.util.spec_from_file_location('simulator_app', Path(__file__).with_name('ios-simulator-app.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class SimulatorBuild(unittest.TestCase):
    def extract(self, root, platform='iPhoneSimulator', link=False):
        archive = root / 'build.zip'
        manifest = dict(CFBundleIdentifier='org.example.QA', CFBundleExecutable='QA',
                        CFBundlePackageType='APPL', CFBundleSupportedPlatforms=[platform])
        with zipfile.ZipFile(archive, 'w') as bundle:
            bundle.writestr('QA.app/Info.plist', plistlib.dumps(manifest, fmt=plistlib.FMT_BINARY))
            bundle.writestr('QA.app/QA', b'sample fixture')
            if link:
                member = zipfile.ZipInfo('QA.app/link')
                member.external_attr = (stat.S_IFLNK | 0o777) << 16
                bundle.writestr(member, 'QA')
        return module.unpack(archive, root / 'out')

    def test_simulator_build(self):
        with tempfile.TemporaryDirectory() as name:
            self.assertEqual(self.extract(Path(name))['bundleId'], 'org.example.QA')

    def test_dsym_archive_used_by_symbolicator(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            archive = root / 'symbols.zip'
            member = 'Example.app.dSYM/Contents/Resources/DWARF/Example'
            with zipfile.ZipFile(archive, 'w') as bundle:
                bundle.writestr(member, b'DWARF fixture')
            extraction = subprocess.run([sys.executable, '-I', module.__file__, str(archive), str(root / 'out'), 'dsym'],
                                        capture_output=True, check=True, text=True)
            result = json.loads(extraction.stdout)
            self.assertEqual(len(result), 1)
            self.assertEqual((root / 'out' / result[0]).read_bytes(), b'DWARF fixture')

    def test_incompatible_builds(self):
        for options in [dict(platform='iPhoneOS'), dict(link=True)]:
            with self.subTest(options=options), tempfile.TemporaryDirectory() as name:
                with self.assertRaises(ValueError):
                    self.extract(Path(name), **options)

if __name__ == '__main__':
    unittest.main()
