"""Verify the shell policy with empty fixtures. No emulator or GPU is started."""
from itertools import product
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

BASH = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else shutil.which("bash")
HERE = Path(__file__).resolve().parent

HARNESS = r"""
set -euo pipefail
PATH=/usr/bin:$PATH
source ./rdf-video.sh
source ./rdf-snapshots.sh
extra=()
while read -r mode opt lib driver network preload sdk state playback; do
    unset LD_PRELOAD ANDROID_EMU_MEDIA_DECODER_CUDA_VPX
    VP9_PLAYBACK=$playback
    LD_LIBRARY_PATH=/existing
    if [[ $opt != unset ]]; then ANDROID_EMU_MEDIA_DECODER_CUDA_VPX=$opt; fi
    if [[ $preload == yes ]]; then LD_PRELOAD=/custom; fi
    unset initialize_avd force_cold RDF_REQUIRE_EXISTING RDF_QUICK_BOOT RDF_SNAPSHOTS RDF_SNAPSHOT
    IFS=: read -r RDF_PERSISTENCE initialize_avd RDF_REQUIRE_EXISTING RDF_QUICK_BOOT RDF_SNAPSHOTS <<< "${state#temporary}"
    parse_snapshot_options
    configure_video "$mode" "$lib" "$driver" "$network" "$sdk"
    printf "%s|%s\n" "${emulator_env[*]}" "${video_args[*]}"
    [[ $LD_LIBRARY_PATH == /existing ]]
    if [[ $preload == yes ]]; then [[ $LD_PRELOAD == /custom ]]; else [[ -z ${LD_PRELOAD-} ]]; fi
done
"""


class VideoRuntime(unittest.TestCase):
    def test_scoped_launcher_flags(self):
        launcher = (HERE / 'rdf-emulator.sh').read_text(encoding='utf-8')
        args = launcher[launcher.index('emulator_args=('):launcher.index('# The gate remains')]
        self.assertIn('"${video_args[@]}"', args)
        self.assertLess(launcher.index('configure_video "$gpu"'), launcher.index(args))
        self.assertNotIn('-Vulkan', launcher)
        self.assertLess(launcher.index('prepare_persistent_avd /rdf-data'), launcher.index('configure_video "$gpu"'))

    def test_scoped_compatibility(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for script in ('rdf-video.sh', 'rdf-snapshots.sh'):
                shutil.copyfile(HERE / script, root / script)
            for d in ('lib', 'parser', 'driver', 'modem'):
                (root / d).mkdir()
            for f in ('lib/libnvcuvid.so', 'parser/libnvcuvid.so', 'lib/modem-loopback.so',
                      'lib/x11-threads.so', 'driver/libnvcuvid.so.1', 'modem/modem-loopback.so'):
                (root / f).touch()
            lo = '00000000000000000000000000000001 01 80 10 80 lo\n'
            nic = 'fe800000000000000000000000000001 02 40 20 80 eth0\n'
            networks = {'lo': lo, 'dual': lo + nic, 'reversed': nic + lo, 'empty': '', 'invalid': 'broken\n',
                        'wrong_interface': lo.replace(' lo', ' eth0'), 'wrong_address': nic.replace(' eth0', ' lo')}
            for name, data in networks.items():
                (root / name).write_bytes(data.encode())

            cases = list(product(('nvidia', 'swiftshader', 'off'), ('unset', '0', '1', 'true'),
                                 ('lib', 'parser', 'missing'), ('driver', 'absent'),
                                 [*networks, 'unknown'], ('yes', 'no')))
            cases = [(*row, 'absent', 'temporary') for row in cases]
            revisions = {'tested': '37.2.12', 'current': '37.3.10', 'other': '37.2.120', 'old': '37.2.11',
                         'before': '37.3.9', 'after': '37.3.11', 'longer': '37.3.100', 'preview': '37.3.10-rc1',
                         'wrong_minor': '37.2.10', 'wrong_patch': '37.3.12', 'invalid_revision': '37x3x10'}
            for sdk, revision in revisions.items():
                (root / sdk).mkdir()
                (root / sdk / 'source.properties').write_bytes(f'Pkg.Revision={revision}\n'.encode())
            cases += list(product(('nvidia', 'dri'), ('1', '0'), ('lib', 'missing'), ('driver', 'absent'),
                                  ('lo', 'dual'), ('no', 'yes'), ('tested', 'current', 'other', 'old', 'absent'),
                                  ('temporary', 'avd-v1')))
            cases = [(*row, 'default') for row in cases]
            cases += list(product(('nvidia', 'off'), ('unset', '1', '0', 'true'),
                                  ('lib', 'parser', 'missing'), ('driver', 'absent'), ('lo', 'dual'),
                                  ('no', 'yes'), ('tested', 'current', 'other', 'absent'), ('temporary', 'avd-v1'),
                                  ('nvdec-gles', 'NVDEC-GLES', 'nvdec-gles,-verbose')))
            # A nearby or malformed version must fail even when every other check succeeds.
            cases += list(product(('nvidia',), ('unset', '1'), ('lib',), ('driver',), ('lo',), ('no',),
                                  revisions, ('temporary',), ('nvdec-gles',)))
            # First start from the panel, interrupted creation, re-open and optional snapshots.
            boots = [':'.join(row) for row in product(('avd-v1',), ('yes', 'no'), ('0', '1'), ('0', '1'), ('0', '1'))]
            cases += list(product(('nvidia', 'off'), ('unset', '1', '0'), ('lib', 'parser'), ('driver',),
                                  ('lo',), ('no', 'yes'), ('tested', 'current', 'old'), boots, ('nvdec-gles',)))
            # The modem must also work without any decoder libraries or GPU on a saved device.
            cases += list(product(('off', 'nvidia', 'dri'), ('unset',), ('modem',), ('absent',), [*networks, 'unknown'],
                                  ('no', 'yes'), ('absent',), ['temporary', *boots], ('default',)))
            commands = ''.join(' '.join(row) + '\n' for row in cases)
            result = subprocess.run([BASH, '-c', HARNESS], cwd=root, input=commands.encode(),
                                    capture_output=True, timeout=45, check=True)
            actual = result.stdout.decode().splitlines()
            self.assertEqual(len(actual), len(cases))
            for row, output in zip(cases, actual):
                mode, opt, lib, driver, net, preload, sdk, state, playback = row
                expected = []
                fresh = state in ('temporary', 'avd-v1:yes:0:0:0')
                compatible = (mode == 'nvidia' and sdk in ('tested', 'current') and fresh
                              and lib == 'lib' and driver == 'driver' and preload == 'no'
                              and playback == 'nvdec-gles' and opt in ('unset', '1'))
                if compatible:
                    expected.append('ANDROID_EMU_MEDIA_DECODER_CUDA_VPX=1')
                shims = []
                if mode in ('off', 'nvidia', 'dri') and lib in ('lib', 'modem') and net == 'lo' and preload == 'no':
                    shims.append(f'{lib}/modem-loopback.so')
                if mode == 'nvidia' and (opt == '1' or compatible) and lib in ('lib', 'parser') and driver == 'driver':
                    expected.append(f'LD_LIBRARY_PATH={lib}:/existing')
                    if lib == 'lib' and preload == 'no' and (sdk == 'tested' or compatible) and fresh:
                        shims.append('lib/x11-threads.so')
                if shims:
                    expected.append('LD_PRELOAD=' + ':'.join(shims))
                env, args = output.split('|')
                self.assertEqual(env, ' '.join(expected), row)
                self.assertEqual(args, '-feature -Vulkan' if compatible else '', row)
