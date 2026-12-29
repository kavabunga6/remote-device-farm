"""Import selected SDK files into the image kit. Never run vendor code."""
import importlib.util
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile

_spec = importlib.util.spec_from_file_location("rdf_ramdisk", Path(__file__).with_name("ramdisk.py"))
_ramdisk = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_ramdisk)

PACKAGE = re.compile(
    r"system-images;android-([0-9]+)(?:\.[0-9]+)?(?:-ext[0-9]+)?;"
    r"([a-z0-9][a-z0-9_.-]*);(x86_64|x86|arm64-v8a)"
)
PRIVATE = {".android", "adbkey", "adbkey.pub", "adb_keys", ".emulator_console_auth_token",
           "userdata-qemu.img", "userdata-qemu.img.qcow2", "sdcard.img", ".env"}


def source_directory(root, relative):
    """Check each ancestor before following the path in the read-only mount."""
    path = root
    for part in relative.parts:
        path = path / part
        if path.is_symlink() or not path.is_dir():
            raise ValueError(f"missing or linked SDK directory: {relative}")
    return path


def sdk_components(mount, sdk_path, package):
    match = PACKAGE.fullmatch(package)
    if not match or int(match[1]) < 21 or "xr" in match[2]:
        raise ValueError("set SYSTEM_IMAGE to a supported SDK package, e.g. system-images;android-34;google_apis;x86_64")
    if not re.fullmatch(r"/[A-Za-z0-9_+./-]+", sdk_path) or any(
            part in ("", ".", "..") for part in sdk_path.split("/")[1:]):
        raise ValueError("RDF_SDK_ROOT must be an absolute SDK directory without . or ..")
    sdk = source_directory(mount, Path(sdk_path[1:]))
    image = Path(*package.split(";"))
    for relative in (Path("emulator"), Path("platform-tools"), image):
        source_directory(sdk, relative)
    for file in ("emulator/emulator", "platform-tools/adb"):
        path = sdk / file
        if path.is_symlink() or not path.is_file() or not path.stat().st_size or not os.access(path, os.X_OK):
            raise ValueError(f"missing executable SDK file: {file}")
    if not any((sdk / image / name).is_file() and not (sdk / image / name).is_symlink()
               and (sdk / image / name).stat().st_size for name in ("system.img", "system.img.qcow2")):
        raise ValueError("missing Android system disk")
    ramdisk = sdk / image / "ramdisk.img"
    if ramdisk.is_symlink() or not ramdisk.is_file() or not 0 < ramdisk.stat().st_size <= 256 * 1024 * 1024:
        raise ValueError("missing, linked or oversized Android ramdisk")
    return sdk, image


def component_entries(directory):
    def fail(error):
        # os.walk skips unreadable directories unless an error handler is set.
        raise error

    for parent, directories, files in os.walk(directory, onerror=fail, followlinks=False):
        for name in directories + files:
            yield Path(parent) / name


def check_link(root, relative):
    # Reject even a temporary escape followed by a link back into the SDK.
    # A relative path outside this component could resolve differently in the output.
    path = root
    remaining = list(reversed(relative.parts))
    hops = 0
    while remaining:
        part = remaining.pop()
        if part == "..":
            if path == root:
                raise ValueError(f"link outside SDK component: {relative}")
            path = path.parent
            continue
        entry = path / part
        mode = entry.lstat().st_mode
        if stat.S_ISLNK(mode):
            link = Path(os.readlink(entry))
            hops += 1
            if link.is_absolute() or hops > 40:
                raise ValueError(f"invalid SDK link: {relative}")
            remaining.extend(reversed(link.parts))
        else:
            if remaining and not stat.S_ISDIR(mode):
                raise ValueError(f"expected SDK directory in link: {relative}")
            path = entry


def validated_tree(directory):
    # The SDK includes relative shared-library links. Preserve those only
    # inside the same component, without dereferencing them during copying.
    for path in component_entries(directory):
        relative = path.relative_to(directory)
        if path.name in PRIVATE or path.name.endswith(".avd"):
            raise ValueError(f"unexpected credentials or device state in SDK: {relative}")
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            check_link(directory, relative)
        elif not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
            raise ValueError(f"unsupported special file: {relative}")
        yield path, relative, mode


def copy_component(source, destination, secured=None):
    destination.mkdir(parents=True)
    for path, relative, mode in validated_tree(source):
        output = destination / relative
        if stat.S_ISLNK(mode):
            output.symlink_to(os.readlink(path))
        elif stat.S_ISDIR(mode):
            output.mkdir()
        else:
            if secured is not None and relative == Path("ramdisk.img"):
                output.write_bytes(secured)
            else:
                shutil.copyfile(path, output)
            output.chmod(0o755 if mode & 0o111 else 0o644)


def import_sdk(mount, sdk_path, package, target):
    if target.exists() or target.is_symlink():
        raise ValueError("SDK destination already exists")
    sdk, image = sdk_components(mount, sdk_path, package)
    secured = _ramdisk.secure_ramdisk((sdk / image / "ramdisk.img").read_bytes())
    # Stage on the same filesystem. A failed import must never leave a
    # partially configured SDK, even when disk space runs out mid-copy.
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".rdf-import-") as stage:
        tree = Path(stage) / "sdk"
        for component in (Path("emulator"), Path("platform-tools"), image):
            copy_component(sdk / component, tree / component,
                           secured if component == image else None)
        tree.rename(target)


if __name__ == "__main__":
    try:
        import_sdk(Path("/mnt/rdf-source"), os.environ.get("RDF_SDK_ROOT", "/opt/android"),
                   os.environ.get("SYSTEM_IMAGE", ""), Path("/opt/android"))
    except (ValueError, OSError, RuntimeError) as error:
        sys.exit(f"rdf-image-kit: {error}")
