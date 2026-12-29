#!/usr/bin/env python3
"""Offline backup, isolated rehearsal and restore of a saved Android session."""
import argparse
from contextlib import contextmanager
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import time
from uuid import uuid4

from android_disk_archive import read_header, sync_dir

PREFIX = 'remote-device-farm.'
SERIAL = PREFIX + 'avd-identity'
RADIOS = PREFIX + 'avd-radios'
# Archive a closed set of modes, never a caller-controlled Docker label map.
# Unmarked disks and v1 archives made before this extension use the legacy mode.
AVD_MODES = {None: {}, 'identity-v1': {SERIAL: 'v1'}, 'radios-v1': {SERIAL: 'v1', RADIOS: 'v1'}}
UUID = r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
SHA = r'[a-f0-9]{64}'
IMAGE = r'[A-Za-z0-9_./:\[\]-]+/rdf-emulator@sha256:' + SHA
WORKER = Path(__file__).with_name('android_disk_archive.py')
SQL = """
BEGIN;
SET LOCAL idle_in_transaction_session_timeout='45min';
SET LOCAL statement_timeout='5s';
SELECT id FROM virtual_devices WHERE id=:'device' AND owner_user_id=:'owner' FOR UPDATE NOWAIT;
"""
# Re-read the lease in a separate statement after acquiring the same lock as start/delete.
IDENTITY = """
SELECT json_build_object('id',d.id,'owner',d.owner_user_id,'disk',d.disk_id,'request',d.request_id,
  'agent',d.host_id,'image',d.pinned_image,'profile',d.profile_id,
  'settings',encode(sha256(convert_to(jsonb_build_array(d.launch_options,p.android_version,p.device_type,
     p.device_model,p.resolution,p.abi,p.guest_memory_mb,p.guest_cores,p.memory_mb,p.cpu,p.disk_gb,
     p.sdcard_gb,p.container_env,p.docker_options,p.emulator_params)::text,'UTF8')),'hex'))
FROM virtual_devices d JOIN virtual_device_boots b ON b.device_id=d.id JOIN profiles p ON p.id=d.profile_id
WHERE d.id=:'device' AND d.owner_user_id=:'owner' AND NOT d.deleting AND b.booted
 AND NOT EXISTS (SELECT 1 FROM sessions WHERE id=d.request_id)
 AND NOT EXISTS (SELECT 1 FROM queue_entries WHERE (id=d.request_id OR virtual_device_id=d.id)
      AND (state='waiting' OR (state='assigned' AND resolved_at IS NULL)));
"""


class Refused(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def docker(*args, timeout=30):
    call = subprocess.run(['docker', *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    require(not call.returncode, 'Docker operation failed: ' + args[0])
    return call.stdout.decode().strip()


def row(proc, query):
    proc.stdin.write((query + "SELECT 'complete';\n").encode())
    proc.stdin.flush()
    data = b''
    deadline = time.monotonic() + 10
    while not data.endswith(b'complete\n'):
        require(len(data) < 16384 and select.select([proc.stdout], [], [], max(0, deadline - time.monotonic()))[0],
                'database lock timed out')
        chunk = os.read(proc.stdout.fileno(), 16384)
        require(chunk, 'database unavailable or lock lost')
        data += chunk
    lines = data.splitlines()
    require(len(lines) == 2, 'missing, active or unconfirmed saved session')
    return lines[0].decode()


@contextmanager
def locked(args):
    command = 'exec psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v device="$1" -v owner="$2"'
    proc = subprocess.Popen(['docker', 'exec', '-i', args.postgres, 'sh', '-ec', command, 'sh', args.session, args.owner],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        require(row(proc, SQL) == args.session, 'wrong owner or session')
        identity = json.loads(row(proc, IDENTITY))
        require(identity['agent'] == args.agent and re.fullmatch(UUID, identity['disk'] or '') and
                re.fullmatch(UUID, identity['request'] or '') and re.fullmatch(IMAGE, identity['image'] or ''),
                'wrong node or incomplete disk metadata')

        def confirm():
            require(json.loads(row(proc, IDENTITY)) == identity, 'saved session changed')

        yield identity, confirm
    finally:
        try:
            proc.stdin.close()  # psql disconnect rolls back the read-only work and releases the row
        except BrokenPipeError:
            pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        proc.stdout.close()


def labels(identity):
    base = {PREFIX + key: value for key, value in {
        'managed': 'true', 'agent': identity['agent'], 'role': 'avd-v1',
        'virtual-device': identity['disk'], 'owner': identity['owner'],
        'image-digest': identity['image'].split('@')[1]}.items()}
    return {**base, **AVD_MODES[identity.get('avd')]}


def volume_identity(identity, meta):
    features = {key: meta[key] for key in (SERIAL, RADIOS) if key in meta}
    for mode, flags in AVD_MODES.items():
        if features == flags:
            return dict(identity, avd=mode) if mode else identity
    raise Refused('unsupported AVD volume labels')


def archive_identity(stream, identity):
    actual, _ = read_header(stream)
    require(actual == identity or any(actual == dict(identity, avd=mode) for mode in AVD_MODES if mode),
            'wrong saved session or unsupported AVD mode')
    return actual


def check_image(identity):
    image = json.loads(docker('image', 'inspect', identity['image']))[0]
    meta = image['Config'].get('Labels') or {}
    require(identity['image'] in image['RepoDigests'] and meta.get(PREFIX + 'persistence') == 'avd-v1'
            and meta.get(PREFIX + 'contract') == 'emulator-v1', 'incompatible local image')
    if identity.get('avd') == 'radios-v1':
        require(meta.get(RADIOS) == 'v1', 'image lacks required virtual radio support')


def check_volume(name, expected, helper='', *, discover=False):
    volume = json.loads(docker('volume', 'inspect', name))[0]
    meta = volume.get('Labels') or {}
    require(volume['Name'] == name and volume['Driver'] == volume['Scope'] == 'local' and not volume['Options']
            and all(meta.get(k) == v for k, v in expected.items()), 'wrong volume or owner')
    if not discover:
        require(all((k in meta) == (k in expected) for k in (SERIAL, RADIOS)), 'AVD mode changed')
    require(docker('ps', '-aq', '--no-trunc', '--filter', 'volume=' + name) == helper, 'volume busy')
    return meta


def create_volume(name, expected):
    require(name not in docker('volume', 'ls', '-q').splitlines(), 'restore target exists')
    # Docker may return an existing volume after a concurrent create. Only trust our nonce.
    expected[PREFIX + 'restore-id'] = uuid4().hex
    flags = [item for k, v in expected.items() for item in ('--label', k + '=' + v)]
    require(docker('volume', 'create', '--driver', 'local', *flags, name) == name, 'volume creation failed')
    check_volume(name, expected)


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024**2), b''):
            digest.update(chunk)
    return digest.hexdigest()


def check_path(args):
    path = args.archive
    require(path.is_absolute() and path.resolve() == path and not re.search(r'[,"\n\r]', str(path)), 'unsafe archive path')
    folder = path.parent.stat()
    require(folder.st_uid == os.geteuid() and not folder.st_mode & 0o077, 'use a private directory (0700)')
    if args.action == 'backup':
        require(not args.sha256 and not os.path.lexists(path), 'backup must use a new file')
        return
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o077 and
            info.st_uid == os.geteuid(), 'unsafe archive file')
    require(re.fullmatch(SHA, args.sha256 or '') and checksum(path) == args.sha256, 'untrusted archive digest')


@contextmanager
def helper(args, name, expected, identity):
    backup = args.action == 'backup'
    writer = 'rdf-writer-' + identity['disk']
    cid = docker('create', '--name', writer, '--network=none', '--log-driver=none', '--pull=never',
                 '--read-only', '--cpus=1', '--memory=256m', '--memory-swap=256m', '--pids-limit=32',
                 '--security-opt=no-new-privileges', '--cap-drop=ALL', '--cap-add=DAC_OVERRIDE',
                 *([] if backup else ['--cap-add=CHOWN', '--cap-add=FOWNER']),
                 '--user=0:0', '--entrypoint=sleep',
                 '--mount', f'type=volume,source={name},target=/disk,volume-nocopy' + (',readonly' if backup else ''),
                 '--mount', f'type=bind,source={args.archive},target=/snapshot' + ('' if backup else ',readonly'),
                 args.helper_image, '2400')
    require(re.fullmatch(SHA, cid), 'invalid backup helper')
    try:
        check_volume(name, expected, cid)
        docker('start', cid)
        worker = WORKER.read_text('utf-8')

        def run(action):
            check_volume(name, expected, cid)
            return docker('exec', cid, 'python3', '-I', '-c', worker, action, json.dumps(identity), timeout=1800)

        yield run
        check_volume(name, expected, cid)
    finally:
        docker('rm', '-f', cid)  # only this helper ID, never the emulator
        check_volume(name, expected)


def operate(args):
    started = time.monotonic()
    check_path(args)
    with locked(args) as (identity, confirm):
        rehearsal = args.action == 'rehearse'
        name = 'rdf-rehearsal-' + uuid4().hex if rehearsal else 'rdf-avd-' + identity['disk']
        if args.action == 'backup':
            identity = volume_identity(identity, check_volume(name, labels(identity), discover=True))
        else:
            with gzip.open(args.archive, 'rb') as stream:
                identity = archive_identity(stream, identity)
        check_image(identity)
        expected = labels(identity)
        if args.action == 'backup':
            os.close(os.open(args.archive, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        else:
            create_volume(name, expected)
        try:
            with helper(args, name, expected, identity) as run:
                confirm()
                if args.action == 'backup':
                    run('backup')
                    with args.archive.open('rb') as stream:
                        os.fsync(stream.fileno())
                    sync_dir(args.archive.parent)
                    digest = checksum(args.archive)
                else:
                    created = int(run('restore'))
                    digest = checksum(args.archive)
                    require(digest == args.sha256, 'changed archive')
                    confirm()
                    run('publish')
                confirm()
        finally:
            if rehearsal:
                check_volume(name, expected)
                docker('volume', 'rm', name)
    return {'operation': args.action, 'sha256': digest, 'bytes': args.archive.stat().st_size,
            'elapsedSeconds': round(time.monotonic() - started, 2),
            'ageSeconds': 0 if args.action == 'backup' else int(time.time()) - created}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('backup', 'rehearse', 'restore'))
    for flag in ('session', 'owner', 'agent', 'postgres', 'helper-image'):
        parser.add_argument('--' + flag, required=True)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--sha256')
    args = parser.parse_args()
    require(re.fullmatch(UUID, args.owner) and re.fullmatch(UUID, args.session)
            and re.fullmatch(r'sha256:' + SHA, args.helper_image)
            and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', args.postgres), 'invalid identifier')
    os.umask(0o077)
    print(json.dumps(operate(args)))


if __name__ == '__main__':
    try:
        main()
    except Refused as error:
        sys.exit(str(error))
    except (OSError, KeyError, ValueError, TypeError, IndexError, subprocess.SubprocessError):
        sys.exit('Disk operation failed. Keep the node offline and check the archive and volume before retrying.')
