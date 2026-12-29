"""Reproducible sparse filesystem round trips and Docker/DB failure sequences."""
from contextlib import contextmanager
import gzip
import importlib.util
import io
import json
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
from uuid import UUID

SCRIPTS = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('disk', SCRIPTS / 'android-disk.py')
disk = importlib.util.module_from_spec(spec)
with mock.patch.object(sys, 'path', [str(SCRIPTS), *sys.path]):
    import android_disk_archive as archive
    spec.loader.exec_module(disk)

IDENTITY = dict(id=str(UUID(int=1)), disk=str(UUID(int=2)), agent='agent', owner=str(UUID(int=3)),
                request=str(UUID(int=4)), image='example.test/rdf-emulator@sha256:' + 'a'*64,
                settings='b'*64, profile='phone')


def fixture(folder, seed):
    rng = random.Random(seed)
    folder.mkdir()
    (folder / '.writer').touch()
    device = folder / 'device'
    avd = device / 'avd/rdf.avd'
    avd.mkdir(parents=True)
    (device / 'layout').write_text('system-images/android-37/google_apis/x86_64 phone 1080x2400@420 8192 128 2048 2\n')
    (device / 'avd/rdf.ini').write_text('path=/rdf-data/device/avd/rdf.avd')
    (avd / 'config.ini').write_text('hw.sdCard=yes')
    for path in (avd / 'userdata-qemu.img', device / 'sdcard.img'):
        with path.open('wb') as sparse:
            sparse.truncate(4 * 1024**2)
            for _ in range(10):
                sparse.seek(rng.randrange(3 * 1024**2))
                sparse.write(bytes([rng.randrange(256)]) * rng.randrange(1, 12000))
        path.chmod(rng.choice((0o600, 0o640, 0o644)))
    (avd / 'relative').symlink_to('../rdf.ini')
    (avd / 'absolute').symlink_to('/opt/android/sdk/config')
    return folder


@unittest.skipUnless(sys.platform == 'linux', 'the worker runs on Linux Docker')
class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_round_trip_on_a_buffered_live_database_pipe(self):
        peer = ("import sys\nfor line in sys.stdin:\n"
                " if line.strip() == \"SELECT 'complete';\": print('found\\ncomplete', flush=True)")
        with subprocess.Popen([sys.executable, '-c', peer], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            for query in [disk.SQL, disk.IDENTITY, disk.IDENTITY]:
                self.assertEqual(disk.row(proc, query), 'found')

    def test_worker_lock_space_and_restore_from_staged_snapshot(self):
        import fcntl
        source = fixture(self.root / 'src', 33)
        target = self.root / 'isolated'
        target.mkdir()
        path = self.root / 'archive.gz'
        with mock.patch.object(archive, 'ARCHIVE', path), mock.patch.object(archive, 'ROOT', source):
            with (source / '.writer').open('rb') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                with self.assertRaises(BlockingIOError):
                    archive.run('backup', IDENTITY)
                self.assertFalse(path.exists())
            with mock.patch.object(archive.shutil, 'disk_usage', return_value=SimpleNamespace(free=archive.RESERVE)):
                with self.assertRaises(ValueError):
                    archive.run('backup', IDENTITY)
            archive.run('backup', IDENTITY)
            with mock.patch.object(archive, 'ROOT', target), mock.patch('builtins.print'):
                archive.run('restore', IDENTITY)
                self.assertFalse((target / 'device').exists())
                archive.run('publish', IDENTITY)
                with self.assertRaises(ValueError):
                    archive.run('restore', IDENTITY)
            self.assertTrue((target / '.writer').is_file())
            self.assertEqual(disk.checksum(source / 'device/sdcard.img'), disk.checksum(target / 'device/sdcard.img'))
            self.assertEqual(disk.checksum(source / 'device/avd/rdf.avd/userdata-qemu.img'),
                             disk.checksum(target / 'device/avd/rdf.avd/userdata-qemu.img'))

    def test_sparse_round_trip_both_disks_links_and_metadata(self):
        for seed in range(11):
            source = fixture(self.root / ('original' + str(seed)), seed)
            mode = (None, 'identity-v1', 'radios-v1')[seed % 3]
            identity = dict(IDENTITY, avd=mode) if mode else IDENTITY
            if mode == 'radios-v1':
                layout = source / 'device/layout'
                layout.write_text(layout.read_text().strip() + ' radios-v1:' + 'd'*64 + '\n')
                (source / 'device/avd/rdf.avd/netsim.ini').write_text('bluetooth.address = 06:12:34:56:78:90\n')
            target = self.root / ('target' + str(seed))
            target.mkdir()
            blob = io.BytesIO()
            archive.save(source, blob, disk.volume_identity(IDENTITY, disk.labels(identity)))
            self.assertLess(blob.tell(), 1024**2)
            blob.seek(0)
            recovered = disk.archive_identity(blob, IDENTITY)
            self.assertEqual(disk.labels(recovered), disk.labels(identity))
            blob.seek(0)
            archive.restore(target, blob, recovered)
            self.assertFalse((target / 'device').exists())
            with mock.patch.object(archive, 'ROOT', target):
                archive.run('publish', recovered)
            for path in archive.entries(source / 'device'):
                restored = target / path.relative_to(source)
                left, right = path.lstat(), restored.lstat()
                for attr in ('st_uid', 'st_gid', 'st_mode', 'st_mtime_ns'):
                    self.assertEqual(getattr(left, attr), getattr(right, attr))
                if path.is_symlink():
                    self.assertEqual(os.readlink(str(path)), os.readlink(str(restored)))
                elif path.is_file():
                    self.assertEqual(left.st_size, right.st_size)
                    if left.st_blocks * 512 < left.st_size:
                        self.assertLess(right.st_blocks, 2048)
                    with path.open('rb') as original, restored.open('rb') as copy:
                        for start, n in archive.extents(original.fileno(), left.st_size):
                            original.seek(start)
                            copy.seek(start)
                            self.assertEqual(original.read(n), copy.read(n))

    def test_every_identity_field_is_bound_and_corruption_never_publishes(self):
        blob = io.BytesIO()
        archive.save(fixture(self.root / 'src', 52), blob, IDENTITY)
        for key in IDENTITY:
            with self.assertRaises(ValueError):
                archive.restore(self.root / 'absent', io.BytesIO(blob.getvalue()), dict(IDENTITY, **{key: 'changed'}))
        rng = random.Random(202612)
        for i in range(15):
            target = self.root / str(i)
            target.mkdir()
            data = blob.getvalue()[:rng.randrange(blob.tell())]
            with self.assertRaises(ValueError):
                archive.restore(target, io.BytesIO(data), IDENTITY)
            self.assertFalse((target / 'device').exists())

    def test_malicious_records_are_rejected(self):
        def item(name, kind='dir', data=None):
            return [kind, name, 0, 0, 0o700, 1, data]
        cases = [[item(path)] for path in ('/absolute', 'device/../outside', 'device//foo', '.', 'device/./foo')]
        cases += [[item('device', 'file', 0)], [item('device/f', 'file', -1)],
                  [item('device/f', 'file', archive.LIMIT+1)], [item('device/f', 'file', 1), [1, 1]],
                  [item('device/alias', 'link', '/opt/android/sdk'), item('device/alias/child')],
                  [item('device/alias', 'link', '/etc/passwd')], [item('device/alias', 'link', '../../outside')],
                  [item('device/f', 'hardlink', 'device/layout')], [item('device/pipe', 'fifo')]]
        for number, bad in enumerate(cases):
            target = self.root / str(number)
            target.mkdir()
            blob = io.BytesIO()
            for row in [[archive.FORMAT, IDENTITY, 1], item('device'), *bad, []]:
                archive.record(blob, row)
            blob.seek(0)
            with self.assertRaises((ValueError, FileExistsError)):
                archive.restore(target, blob, IDENTITY)
            self.assertFalse((target / 'device').exists())
            self.assertFalse((target / 'outside').exists())

    def test_empty_volume_busy_creator_race_and_changed_lease(self):
        source = fixture(self.root / 'src', 12)
        args = SimpleNamespace(action='backup', archive=self.root / 'backup.gz', sha256=None)
        with gzip.open(args.archive, 'wb') as stream:
            archive.save(source, stream, IDENTITY)
        args.archive.chmod(0o600)
        args.action = 'restore'
        args.sha256 = disk.checksum(args.archive)
        expected = 'rdf-avd-' + IDENTITY['disk']
        mutations = []

        @contextmanager
        def lock(_):
            yield IDENTITY, mock.Mock(side_effect=[None, disk.Refused('lost')])

        @contextmanager
        def helper(*_):
            def run(step):
                mutations.append(step)
                return '1'
            yield run

        with mock.patch.object(disk, 'locked', lock), mock.patch.object(disk, 'helper', helper), \
             mock.patch.object(disk, 'check_image'), mock.patch.object(disk, 'docker') as docker:
            # Missing name at inspect -> someone else creates it -> never use that volume.
            docker.side_effect = ['', expected, json.dumps([dict(Name=expected, Driver='local', Scope='local',
                                                                Options=None, Labels=disk.labels(IDENTITY))])]
            with self.assertRaises(disk.Refused):
                disk.operate(args)
            self.assertEqual(mutations, [])
            with mock.patch.object(disk, 'create_volume'):
                with self.assertRaisesRegex(disk.Refused, 'lost'):
                    disk.operate(args)
            self.assertEqual(mutations, ['restore'])
            with self.assertRaises(disk.Refused):
                disk.operate(SimpleNamespace(action='restore', archive=args.archive, sha256='c'*64))
            self.assertNotIn('publish', mutations)


class DockerGuardTests(unittest.TestCase):
    def test_only_known_volume_modes_survive_a_round_trip(self):
        rng = random.Random(631)
        name = 'rdf-avd-' + IDENTITY['disk']
        supported = {(None, None): None, ('v1', None): 'identity-v1', ('v1', 'v1'): 'radios-v1'}
        for serial in [None, '', 'v1', 'v2']:
            for radio in [None, '', 'v1', 'v2']:
                meta = {k: v for k, v in [(disk.SERIAL, serial), (disk.RADIOS, radio)] if v is not None}
                meta[disk.PREFIX + 'restore-id'] = 'old'
                if (serial, radio) not in supported:
                    with self.assertRaises(disk.Refused):
                        disk.volume_identity(IDENTITY, meta)
                    continue
                identity = disk.volume_identity(IDENTITY, meta)
                self.assertEqual(identity.get('avd'), supported[(serial, radio)])
                expected = disk.labels(identity)
                self.assertNotIn(disk.PREFIX + 'restore-id', expected)
                for _ in range(40):
                    mutated = dict(identity)
                    field = rng.choice([*IDENTITY, 'extra', 'avd'])
                    mutated[field] = rng.choice([None, {}, 'v2', {'owner': 'other'}, ''])
                    blob = io.BytesIO()
                    archive.record(blob, [archive.FORMAT, mutated, 1])
                    blob.seek(0)
                    with self.assertRaises(disk.Refused):
                        disk.archive_identity(blob, IDENTITY)
                changed = dict(expected)
                if disk.RADIOS in changed:
                    del changed[disk.RADIOS]
                else:
                    changed[disk.RADIOS] = 'v1'
                volume = dict(Name=name, Driver='local', Scope='local', Options={}, Labels=changed)
                with mock.patch.object(disk, 'docker', side_effect=[json.dumps([volume]), '']):
                    with self.assertRaises(disk.Refused):
                        disk.check_volume(name, expected)

    def test_required_radio_binding_cannot_be_added_or_dropped(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)
            (path / 'avd/rdf.avd').mkdir(parents=True)
            for field in archive.REQUIRED:
                (path / field).write_bytes(b'x')
            base = 'system-images/android-37/google_apis/x86_64 phone 1080x2400@420 8192 0 2048 2'
            for suffix in ['', ' radios-v1:' + '0'*64, ' radios-v2:' + '0'*64,
                           ' radios-v1:' + 'a'*63, ' radios-v1:' + 'g'*64, ' extra field']:
                (path / 'layout').write_text(base + suffix + '\n')
                for mode in disk.AVD_MODES:
                    identity = dict(IDENTITY, avd=mode) if mode else IDENTITY
                    if suffix == (' radios-v1:' + '0'*64 if mode == 'radios-v1' else ''):
                        archive.check_layout(path, identity)
                    else:
                        with self.assertRaises(ValueError):
                            archive.check_layout(path, identity)

    def test_sequence_never_uses_attached_or_falsely_labelled_volumes(self):
        expected = disk.labels(IDENTITY)
        name = 'rdf-avd-' + IDENTITY['disk']
        rng = random.Random(137)
        attached = set()
        for _ in range(300):
            holder = rng.choice(['helper', 'other'])
            if rng.randrange(2):
                attached.add(holder)
            else:
                attached.discard(holder)
            labels = expected.copy()
            if rng.randrange(3) == 1:
                labels[rng.choice(list(labels))] = 'wrong'
            volume = dict(Name=name, Driver='local', Scope='local', Options=None, Labels=labels)
            with mock.patch.object(disk, 'docker', side_effect=[json.dumps([volume]), '\n'.join(sorted(attached))]):
                if labels == expected and attached == {'helper'}:
                    disk.check_volume(name, expected, 'helper')
                else:
                    with self.assertRaises(disk.Refused):
                        disk.check_volume(name, expected, 'helper')


if __name__ == '__main__':
    unittest.main()
