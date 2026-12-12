"""Per-device launchd overrides for a newly allocated, powered-off simulator."""

import os
import plistlib
import re
import stat
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

# Private simulator services, never host launchd jobs. Keep system UI, networking,
# privacy, accessibility, notifications, app installation and developer tools.
SERVICES = tuple("com.apple." + name for name in (
    "PosterBoard", "chronod", "liveactivitiesd",
    "assistantd", "assistant_cdmd", "assistant_service", "corespeechd",
    "siriinferenced", "siriknowledged", "siriactionsd", "sirittsd",
    "speechmaintenanced", "voicebankingd",
    "intelligencecontextd", "intelligenceflowd", "intelligenceplatformd",
    "intelligencetasksd", "knowledgeconstructiond", "suggestd", "proactiveeventtrackerd",
    "spotlightknowledged", "spotlightknowledged.updater", "corespotlightservice",
    "searchd", "searchtoold", "hybridsearchd",
    "photoanalysisd", "mediaanalysisd", "mediaanalysisd.service", "photosface",
    "nanoregistrylaunchd", "nanobackupd", "nanoprefsyncd.2", "nanotimekitcompaniond",
    "fitnesscoachingd", "fitnessintelligenced", "healthappd", "healthcontentd",
    "healtheventsd", "healthrecordsd", "newsd", "tipsd", "weatherd", "tvremoted",
))
ROOT = "/private/var/tmp"
PLIST = "disabled.plist"
MARKER = ".rdf-lightweight.plist"


def validate(udid):
    if not re.fullmatch(r"[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}", udid):
        raise ValueError("Invalid managed simulator UUID")


@contextmanager
def directory(udid, create=False):
    validate(udid)
    path = os.path.join(ROOT, "com.apple.CoreSimulator.SimDevice." + udid)
    if create:
        os.makedirs(path, mode=0o700, exist_ok=True)
    try:
        fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        if create:
            raise
        yield None
        return
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise PermissionError("Unsafe simulator launchd directory")
        yield fd
    finally:
        os.close(fd)


def prepare(udid):
    data = plistlib.dumps(dict.fromkeys(SERVICES, True), fmt=plistlib.FMT_BINARY)
    with directory(udid, create=True) as fd:
        # Atomic exclusive publish. Never replace a pre-existing disabled.plist.
        handle = os.open(MARKER, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         mode=0o600, dir_fd=fd)
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
        os.link(MARKER, PLIST, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)


def cleanup(udid):
    # CoreSimulator may keep this directory after simctl delete. Remove only
    # files belonging to our profile, even on a retry after interrupted prepare.
    with directory(udid) as fd:
        if fd is None:
            return
        try:
            marker = os.stat(MARKER, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        if not stat.S_ISREG(marker.st_mode) or marker.st_uid != os.geteuid():
            raise PermissionError("Unsafe lightweight simulator marker")
        try:
            current = os.stat(PLIST, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            current = None
        if current and os.path.samestat(marker, current):
            os.unlink(PLIST, dir_fd=fd)
        os.unlink(MARKER, dir_fd=fd)


def verify(udid):
    validate(udid)
    command = ["/usr/bin/xcrun", "simctl", "spawn", udid, "launchctl"]
    # Independent read-only snapshots, both required before admitting a lease.
    # Join both workers even if one of the simctl invocations fails.
    with ThreadPoolExecutor(max_workers=2) as pool:
        overrides = pool.submit(subprocess.check_output, command + ["print-disabled", "system"], text=True, timeout=15)
        processes = pool.submit(subprocess.check_output, command + ["list"], text=True, timeout=15)
        disabled, jobs = overrides.result(), processes.result()
    applied = set(re.findall(r'"([^"]+)"\s*=>\s*(?:disabled|true)\b', disabled))
    if not set(SERVICES).issubset(applied):
        raise RuntimeError("CoreSimulator did not apply the lightweight profile")
    running = {parts[2] for line in jobs.splitlines()
               if len(parts := line.split()) == 3 and parts[0].isdigit()}
    if running.intersection(SERVICES):
        raise RuntimeError("A disabled simulator service is still running")


if __name__ == "__main__":
    action, device = sys.argv[1:]
    {"prepare": prepare, "verify": verify, "cleanup": cleanup}[action](device)
