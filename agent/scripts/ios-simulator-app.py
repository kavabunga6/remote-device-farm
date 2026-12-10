"""Unpack one simulator app in an agent-created private staging directory."""
import json
import os
import plistlib
import re
import shutil
import stat
import struct
import sys
import unicodedata
import zipfile
from pathlib import Path

MAX_EXPANDED = 768 * 1024 * 1024

def unpack_bundle(archive, dest, suffix):
    total = 0
    roots = set()
    seen = set()
    # Bound central-directory allocation before ZipFile constructs individual entries.
    with open(archive, 'rb') as raw:
        raw.seek(0, os.SEEK_END)
        end = raw.tell()
        raw.seek(max(0, end - 65557))
        tail = raw.read()
        pos = tail.rfind(b'PK\x05\x06')
        if pos < 0 or len(tail) - pos < 22:
            raise ValueError("Invalid archive")
        disk, directory_disk, count_disk, count, size, offset, comment = struct.unpack_from('<HHHHIIH', tail, pos + 4)
        if (disk or directory_disk or count_disk != count or not 1 <= count <= 20000 or size > 16 * 1024 * 1024
                or offset + size != end - len(tail) + pos or len(tail) - pos != 22 + comment):
            raise ValueError("Unsupported archive layout")
    with zipfile.ZipFile(archive) as source:
        entries = source.infolist()
        if not 1 <= len(entries) <= 20000:
            raise ValueError("Invalid archive")
        for entry in entries:
            name = entry.orig_filename.rstrip("/")
            parts = name.split("/")
            if any(not p or p in (".", "..") or len(p) > 255 or
                   any(ord(c) < 32 or c in ":\\" for c in p) for p in parts):
                raise ValueError("Invalid path")
            if parts[0] == "__MACOSX":
                continue
            roots.add(parts[0])
            mode = entry.external_attr >> 16
            key = unicodedata.normalize("NFD", name).casefold()
            if key in seen or len(roots) != 1 or not parts[0].endswith(suffix) or entry.flag_bits & 1:
                raise ValueError("Expected one .app")
            seen.add(key)
            total += entry.file_size
            if total > MAX_EXPANDED or stat.S_IFMT(mode) not in (0, stat.S_IFDIR, stat.S_IFREG):
                raise ValueError("Invalid bundle member")
            out = dest.joinpath(*parts)
            if entry.is_dir():
                out.mkdir(parents=True, exist_ok=True)
            else:
                out.parent.mkdir(parents=True, exist_ok=True)
                with source.open(entry) as src, open(out, "xb") as target:
                    shutil.copyfileobj(src, target, 65536)
                out.chmod(0o700 if mode & 0o111 else 0o600)
    if len(roots) != 1:
        raise ValueError("Expected one app")
    return dest / roots.pop()

def unpack(archive, dest):
    bundle = unpack_bundle(archive, dest, ".app")
    info = bundle / "Info.plist"
    if info.stat().st_size > 1024 * 1024:
        raise ValueError("Invalid manifest")
    data = plistlib.loads(info.read_bytes())
    identifier = data.get("CFBundleIdentifier", "")
    binary = data.get("CFBundleExecutable", "")
    if (not re.fullmatch(r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", identifier)
            or len(identifier) > 255 or identifier.lower().startswith("com.apple.")
            or not re.fullmatch(r"[\w .-]{1,128}", binary) or binary in (".", "..")
            or data.get("CFBundlePackageType") != "APPL"
            or not isinstance(data.get("CFBundleSupportedPlatforms"), list)
            or "iPhoneSimulator" not in data["CFBundleSupportedPlatforms"]
            or not (bundle / binary).is_file()):
        raise ValueError("Expected an iOS Simulator application")
    (bundle / binary).chmod(0o700)
    return dict(bundle=bundle.name, bundleId=identifier, executable=binary)

if __name__ == "__main__":
    try:
        archive, dest = Path(sys.argv[1]), Path(sys.argv[2])
        if sys.argv[3:] == ["dsym"]:
            bundle = unpack_bundle(archive, dest, ".dSYM")
            dwarfs = sorted((bundle / "Contents" / "Resources" / "DWARF").iterdir())
            if not 1 <= len(dwarfs) <= 16 or not all(p.is_file() for p in dwarfs):
                raise ValueError("Invalid DWARF files")
            print(json.dumps([str(p.relative_to(dest)) for p in dwarfs]))
        else:
            print(json.dumps(unpack(archive, dest)))
    except Exception:
        sys.exit("Invalid iOS Simulator application archive")
