#!/usr/bin/env bash
# End-to-end BuildKit test with inert SDK files. No Android, KVM or GPU.
set -euo pipefail
tmp=$(mktemp -d /tmp/rdf-ikit.XXXXXXXXXXXX)
suffix=${tmp##*.}
kit="rdf-image-kit-test:kit-$suffix"
vendor="rdf-image-kit-test:vendor-$suffix"
result="rdf-image-kit-test:device-$suffix"
cleanup() {
  docker image rm "$result" "$vendor" "$kit" >/dev/null 2>&1 || true
  rm -rf -- "$tmp"
}
trap cleanup EXIT
(cd build/image-kit && sha256sum -c rdf-image-kit-v1.tar.gz.sha256)
tar -xzf build/image-kit/rdf-image-kit-v1.tar.gz -C "$tmp"
docker build --target image-kit -t "$kit" "$tmp"
test -z "$(docker inspect --type image --format '{{index .Config.Labels "remote-device-farm.contract"}}' "$kit")"

mkdir -p "$tmp/vendor"
python3 -B - "$tmp/vendor" <<'PY'
from pathlib import Path
import sys
sys.path.insert(0, "agent/emulator-image")
from test_import_sdk import fixture
root = Path(sys.argv[1])
sdk, image = fixture(root)
(sdk / "adbkey").write_text("never copy")
(root / "vendor-only").write_text("never copy")
(root / "Dockerfile").write_text("FROM scratch\nCOPY . /\nENV VENDOR_ONLY=1\nENTRYPOINT [\"/bin/false\"]\n")
PY
docker build --network none -t "$vendor" "$tmp/vendor"
sed -e "s|vendor-android:local|$vendor|" -e "s|rdf-image-kit:v1|$kit|" "$tmp/Dockerfile.android" > "$tmp/downstream"
build_device() {
  docker build --network none --build-arg RDF_SDK_ROOT=/android/sdk \
    --build-arg "SYSTEM_IMAGE=$1" -f "$tmp/downstream" -t "$result" "$tmp"
}
if build_device 'system-images;android-35;default;x86_64' > "$tmp/rejected" 2>&1; then
  echo 'Missing SDK package accepted' >&2
  exit 1
fi
grep -q 'missing or linked SDK directory' "$tmp/rejected" || { cat "$tmp/rejected" >&2; exit 1; }
package='system-images;android-36.1;google_apis;x86_64'
build_device "$package"
test "$(docker inspect --type image --format '{{index .Config.Labels "remote-device-farm.contract"}}' "$result")" = emulator-v1
test "$(docker inspect --type image --format '{{index .Config.Labels "remote-device-farm.system-image"}}' "$result")" = "$package"
test -z "$(docker inspect --type image --format '{{if .Config.OnBuild}}pending{{end}}' "$result")"
docker run --rm --network none --cap-drop ALL --read-only --pids-limit 64 --memory 128m \
  --security-opt no-new-privileges --entrypoint /bin/bash "$result" -euc '
  test "$RDF_SYSTEM_IMAGE" = "$1"
  test -z "${VENDOR_ONLY-}"
  test -x /usr/local/bin/rdf-adb-auth-gate
  test -r /usr/local/lib/rdf-video.sh
  test -r /usr/local/lib/rdf-vp9/libnvcuvid.so
  test ! -e /usr/local/lib/rdf-vp9/libnvcuvid.so.1
  test ! -e /vendor-only
  test ! -e /opt/android/adbkey
  grep -aq "ro.adb.secure=1" /opt/android/system-images/android-36.1/google_apis/x86_64/ramdisk.img
  /usr/local/bin/rdf-emulator --check-image
' _ "$package"
