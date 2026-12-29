"""Bounded sparse AVD records. Executed inside an isolated, socket-free helper."""
import errno
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import time

FORMAT = 'rdf-avd-v1'
ROOT = Path('/disk')
ARCHIVE = Path('/snapshot')
RESERVE = 1024**3
LIMIT = 384 * 1024**3  # /data + SD + emulator overlays
BLOCK = 1024**2
ZERO_BLOCK = bytes(16384)
REQUIRED = ('layout', 'avd/rdf.ini', 'avd/rdf.avd/config.ini', 'avd/rdf.avd/userdata-qemu.img')


def require(condition):
    if not condition:
        raise ValueError('unsafe or incomplete disk')


def record(stream, value):
    line = json.dumps(value, separators=(',', ':')).encode() + b'\n'
    require(len(line) <= 16384)
    stream.write(line)


def read_record(stream):
    line = stream.readline(16384)
    require(line.endswith(b'\n'))
    return json.loads(line)


def check_name(name, directories):
    require(isinstance(name, str) and 0 < len(name) <= 4096 and '\0' not in name)
    parts = name.split('/')
    require(parts[0] == 'device' and len(parts) <= 64)
    require(not any(p in ('', '.', '..') for p in parts))
    # A symlink can be a leaf only. No entry may ever traverse it.
    require(name == 'device' or name.rpartition('/')[0] in directories)


def check_link(name, target):
    require(isinstance(target, str) and 0 < len(target) <= 4096 and '\0' not in target)
    if target.startswith('/'):
        require(target.startswith(('/opt/android/', '/rdf-data/device/')) and '..' not in target.split('/'))
    else:
        require(os.path.normpath(os.path.join(os.path.dirname(name), target)).startswith('device/'))


def check_layout(folder, identity):
    for name in ('', 'avd', 'avd/rdf.avd'):
        require(stat.S_ISDIR((folder / name).lstat().st_mode))
    for name in REQUIRED:
        info = (folder / name).lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_size > 0)
    require((folder / 'layout').stat().st_size <= 1024)
    layout = (folder / 'layout').read_text('utf-8').split()
    radios = identity.get('avd') == 'radios-v1'
    require(len(layout) == (8 if radios else 7) and layout[0].startswith('system-images/') and layout[4].isdecimal())
    if radios:
        require(re.fullmatch(r'radios-v1:[0-9a-f]{64}', layout[7]))
    if int(layout[4]):
        sd = (folder / 'sdcard.img').lstat()
        require(stat.S_ISREG(sd.st_mode) and sd.st_size > 0)


def extents(fd, size):
    offset = 0
    while offset < size:
        try:
            start = os.lseek(fd, offset, os.SEEK_DATA)
            end = min(os.lseek(fd, start, os.SEEK_HOLE), size)
        except OSError as error:
            if error.errno == errno.ENXIO:
                return
            if error.errno not in (errno.EINVAL, errno.ENOTSUP):
                raise
            start, end = offset, size
        require(offset <= start < end <= size)
        yield start, end - start
        offset = end


def entries(path):
    yield path
    if stat.S_ISDIR(path.lstat().st_mode):
        for child in path.iterdir():
            yield from entries(child)


def save(root, stream, identity, destination=None):
    check_layout(root / 'device', identity)
    if destination:
        require(shutil.disk_usage(destination).free >= RESERVE + 2 * BLOCK)
    record(stream, [FORMAT, identity, int(time.time())])
    total = 0
    directories = set()
    for count, path in enumerate(entries(root / 'device')):
        name = path.relative_to(root).as_posix()
        check_name(name, directories)
        info = path.lstat()
        meta = [name, info.st_uid, info.st_gid, info.st_mode & 0o777, info.st_mtime_ns]
        require(count < 65536 and not (info.st_mode & 0o7000))
        if stat.S_ISDIR(info.st_mode):
            directories.add(name)
            record(stream, ['dir', *meta, None])
        elif stat.S_ISLNK(info.st_mode):
            target = os.readlink(path)
            check_link(name, target)
            record(stream, ['link', *meta, target])
        else:
            total += info.st_size
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and total <= LIMIT)
            record(stream, ['file', *meta, info.st_size])
            with open(path, 'rb', opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW)) as source:
                for start, length in extents(source.fileno(), info.st_size):
                    source.seek(start)
                    while length:
                        if destination:
                            require(shutil.disk_usage(destination).free >= RESERVE + 2 * BLOCK)
                        chunk = source.read(min(length, BLOCK))
                        require(chunk)
                        # Some filesystems report one extent even for a sparse SD card.
                        # Coalesce neighbouring data and skip full zero pages.
                        begin = 0
                        for page in range(0, len(chunk), len(ZERO_BLOCK)):
                            if chunk.startswith(ZERO_BLOCK, page):
                                if begin < page:
                                    record(stream, [start + begin, page - begin])
                                    stream.write(chunk[begin:page])
                                begin = page + len(ZERO_BLOCK)
                        if begin < len(chunk):
                            record(stream, [start + begin, len(chunk) - begin])
                            stream.write(chunk[begin:])
                        start += len(chunk)
                        length -= len(chunk)
            record(stream, [])
    record(stream, [])


def write_file(stream, path, size):
    offset = 0
    with path.open('x+b') as out:
        out.truncate(size)
        while True:
            extent = read_record(stream)
            if extent == []:
                break
            start, length = extent
            require(type(start) is int and type(length) is int)
            require(offset <= start and length > 0 and start + length <= size)
            require(shutil.disk_usage(path).free >= length + RESERVE)
            digest = hashlib.sha256()
            out.seek(start)
            while length:
                chunk = stream.read(min(BLOCK, length))
                require(chunk)
                out.write(chunk)
                digest.update(chunk)
                length -= len(chunk)
            offset = out.tell()
            out.seek(start)
            verified = hashlib.sha256()
            while out.tell() < offset:
                chunk = out.read(min(BLOCK, offset - out.tell()))
                require(chunk)
                verified.update(chunk)
            require(digest.digest() == verified.digest())
        out.flush()
        os.fsync(out.fileno())


def read_header(stream):
    version, actual, created = read_record(stream)
    require(version == FORMAT and isinstance(actual, dict) and type(created) is int and created > 0)
    return actual, created


def check_header(stream, expected):
    actual, created = read_header(stream)
    require(actual == expected)
    return created


def restore(root, stream, expected):
    created = check_header(stream, expected)
    require(not any(root.iterdir()))
    staging = root / '.restoring'
    staging.mkdir(mode=0o700)
    directories, attrs = set(), []
    total = 0
    while True:
        item = read_record(stream)
        if item == []:
            break
        kind, name, uid, gid, mode, mtime, value = item
        check_name(name, directories)
        require(len(attrs) < 65536 and all(type(n) is int for n in (uid, gid, mode, mtime)))
        require(0 <= uid < 2**32-1 and 0 <= gid < 2**32-1 and 0 <= mode <= 0o777)
        path = staging / name
        if kind == 'dir':
            path.mkdir(mode=0o700)
            directories.add(name)
        elif kind == 'link':
            check_link(name, value)
            path.symlink_to(value)
        else:
            require(kind == 'file' and type(value) is int and 0 <= value <= LIMIT - total)
            total += value
            write_file(stream, path, value)
        attrs.append((path, uid, gid, mode, mtime, kind))
    require(stream.read(1) == b'')  # verifies the gzip trailer, including CRC
    check_layout(staging / 'device', expected)
    for path, uid, gid, mode, mtime, kind in reversed(attrs):
        os.chown(path, uid, gid, follow_symlinks=False)
        if kind != 'link':
            os.chmod(path, mode)
        os.utime(path, ns=(mtime, mtime), follow_symlinks=False)
        if kind == 'dir':
            sync_dir(path)
    sync_dir(staging)
    return created


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run(action, identity):
    if action == 'publish':
        check_layout(ROOT / '.restoring/device', identity)
        require(not os.path.lexists(ROOT / 'device'))
        (ROOT / '.writer').touch(mode=0o600, exist_ok=False)
        (ROOT / '.restoring/device').rename(ROOT / 'device')
        (ROOT / '.restoring').rmdir()
        sync_dir(ROOT)
    elif action == 'backup':
        import fcntl
        require(stat.S_ISREG((ROOT / '.writer').lstat().st_mode))
        with open(ROOT / '.writer', 'rb', opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW)) as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            with gzip.open(ARCHIVE, 'wb', compresslevel=1) as stream:
                save(ROOT, stream, identity, ARCHIVE)
    elif action == 'restore':
        with gzip.open(ARCHIVE, 'rb') as stream:
            print(restore(ROOT, stream, identity))
    else:
        raise ValueError('unknown action')


if __name__ == '__main__':
    run(sys.argv[1], json.loads(sys.argv[2]))
