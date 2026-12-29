#!/usr/bin/env bash
# Executed only in a disposable, isolated validation container. Uses this
# image's official SDK tools, with two private ADB servers and fresh keys.
set -Eeuo pipefail
umask 077
work=$(mktemp -d /tmp/rdf-image-check.XXXXXX)
launcher_pid=; farm_pid=; stranger_pid=
cleanup() {
  trap - EXIT TERM INT
  for pid in "$launcher_pid" "$farm_pid" "$stranger_pid"; do
    [[ -z "$pid" ]] || kill -TERM "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 143' TERM INT
fail() {
  echo "ERROR | image.validation: $*" >&2
  [[ ! -f "$work/emulator.log" ]] || tail -n 80 "$work/emulator.log" >&2
  exit 64
}
adb_bin=/opt/android/platform-tools/adb
[[ -x "$adb_bin" && -x /usr/local/bin/rdf-emulator ]] || fail 'image does not implement the farm emulator contract'
[[ -x /opt/android/emulator/emulator && -d /opt/android/system-images ]] || fail 'image must contain an installed emulator and Android system image'
[[ ! -e /opt/android/emulator.tar.gz && ! -e /opt/android/system-images.tar.gz ]] || fail 'runtime SDK archives are not supported; prepare the image during its build'
for role in farm stranger; do
  mkdir -p "$work/$role/.android"
  env HOME="$work/$role" ANDROID_USER_HOME="$work/$role/.android" "$adb_bin" keygen "$work/$role/.android/adbkey" >/dev/null
  env HOME="$work/$role" ANDROID_USER_HOME="$work/$role/.android" ADB_VENDOR_KEYS="$work/$role/.android/adbkey" \
    ADB_MDNS_AUTO_CONNECT=0 ADB_LOCAL_TRANSPORT_MAX_PORT=0 \
    "$adb_bin" -L "localfilesystem:$work/$role/server.sock" --one-device "rdf-image-check-$role" server nodaemon >"$work/$role/server.log" 2>&1 &
  if [[ "$role" == farm ]]; then farm_pid=$!; else stranger_pid=$!; fi
  for ((n=0;n<100;n++)); do [[ ! -S "$work/$role/server.sock" ]] || break; sleep .05; done
  [[ -S "$work/$role/server.sock" ]] || fail 'isolated ADB server did not start'
done
adb_call() {
  local role=$1; shift
  env HOME="$work/$role" ANDROID_USER_HOME="$work/$role/.android" ADB_VENDOR_KEYS="$work/$role/.android/adbkey" \
    ADB_MDNS_AUTO_CONNECT=0 ADB_LOCAL_TRANSPORT_MAX_PORT=0 \
    timeout --kill-after=1s 5s "$adb_bin" -L "localfilesystem:$work/$role/server.sock" "$@"
}
export ADBKEY_PUB; ADBKEY_PUB=$(cat "$work/farm/.android/adbkey.pub")
/usr/local/bin/rdf-emulator >"$work/emulator.log" 2>&1 & launcher_pid=$!
address=$(ip -4 -o addr show dev eth0 | sed -n 's/.* inet \([0-9.]*\)\/.*/\1/p' | head -n 1)
[[ -n "$address" ]] || fail 'isolated management address is missing'
transport="$address:5555"
began=$SECONDS; ready=0
while (( SECONDS-began < 600 )); do
  kill -0 "$launcher_pid" 2>/dev/null || fail 'emulator stopped before Android finished booting'
  adb_call farm connect "$transport" >/dev/null 2>&1 || true
  boot=$(adb_call farm -s "$transport" shell getprop sys.boot_completed 2>/dev/null || true)
  if [[ "${boot//$'\r'/}" == 1 ]]; then ready=1; break; fi
  sleep 2
done
(( ready == 1 )) || fail 'Android did not finish booting within 10 minutes'
boot_seconds=$((SECONDS-began))
secure=$(adb_call farm -s "$transport" shell getprop ro.adb.secure)
[[ "${secure//$'\r'/}" == 1 ]] || fail 'ro.adb.secure must be 1'
# Challenge the exact loopback transport independently of the launcher's gate.
timeout --kill-after=1s 5s /usr/local/bin/rdf-adb-auth-gate --probe "${RDF_RADIO_ADB_PORT:-5557}" ||
  fail 'management ADB does not require authentication'
if [[ -n "${RDF_RADIO_ADB_PORT:-}" ]]; then
  # No listener on this internal port may be reachable from the management
  # or egress network, even if the image also implements the public relay.
  tables=(/proc/net/tcp)
  if [[ -r /proc/net/tcp6 ]]; then tables+=(/proc/net/tcp6); fi
  awk -v port="$(printf '%04X' "$RDF_RADIO_ADB_PORT")" '
    $4 == "0A" && $2 ~ ":" port "$" {
      split($2, address, ":")
      found = 1
      if (address[1] != "0100007F" && address[1] != "00000000000000000000000001000000") unsafe = 1
    }
    END { exit (!found || unsafe) }
  ' "${tables[@]}" || fail 'internal ADB listener is not confined to loopback'
  [[ "${RDF_EXTRA_ARGS:-}" =~ ^-android-serialno\ (RDF[0-9A-F]{16})(\ |$) ]] || fail 'missing test serial'
  expected_serial=${BASH_REMATCH[1]}
  serial=$(adb_call farm -s "$transport" shell getprop ro.serialno)
  [[ "${serial//$'\r'/}" == "$expected_serial" ]] || fail 'unexpected Android test serial'
  # Only some goldfish kernels expose a userspace WLAN prefix.
  prefix=$(adb_call farm -s "$transport" shell getprop vendor.net.wifi_mac_prefix)
  prefix=${prefix//$'\r'/}
  [[ -z "$prefix" || "$prefix" == "$((RDF_RADIO_ADB_PORT - 1))" ]] || fail 'unexpected virtual Wi-Fi prefix'
fi
present=$(adb_call farm -s "$transport" shell cat /sys/devices/system/cpu/present)
expected=0; (( RDF_CORES == 1 )) || expected="0-$((RDF_CORES-1))"
[[ "${present//$'\r'/}" == "$expected" ]] || fail 'guest CPU allocation differs from the requested cores'
meminfo=$(adb_call farm -s "$transport" shell cat /proc/meminfo)
[[ "$meminfo" =~ MemTotal:[[:space:]]+([0-9]+) ]] || fail 'Android MemTotal is unavailable'
memory_kb=${BASH_REMATCH[1]}; requested_kb=$((RDF_RAM_MB*1024))
(( memory_kb >= requested_kb*8/10 && memory_kb <= requested_kb )) || fail 'guest memory allocation differs from the requested RAM'
renderer=$(adb_call farm -s "$transport" shell dumpsys SurfaceFlinger | grep 'GLES:' | head -n 1) || fail 'Android renderer information is unavailable'
case "${RDF_GPU:-off}" in
  off) grep -qi swiftshader <<<"$renderer" || fail 'software renderer is not SwiftShader' ;;
  nvidia) grep -qi NVIDIA <<<"$renderer" || fail 'NVIDIA renderer is not active'; ! grep -Eqi 'swiftshader|llvmpipe|softpipe' <<<"$renderer" || fail 'GPU fell back to software' ;;
  dri) grep -Eqi 'Intel|AMD|Radeon|NVIDIA|Mali|Adreno|Vivante|VideoCore' <<<"$renderer" || fail 'hardware renderer is not active'; ! grep -Eqi 'swiftshader|llvmpipe|softpipe' <<<"$renderer" || fail 'GPU fell back to software' ;;
esac
if [[ -n "${RDF_SCREEN:-}" ]]; then
  size=$(adb_call farm -s "$transport" shell wm size)
  grep -Fq "Physical size: $RDF_SCREEN" <<<"$size" || fail 'Android screen size differs from the generated profile'
fi
features=$(adb_call farm -s "$transport" shell pm list features)
case "${RDF_DEVICE:-phone}" in
  tv) grep -Eq 'android.hardware.type.television|android.software.leanback' <<<"$features" || fail 'system image is not Android TV' ;;
  automotive) grep -q 'android.hardware.type.automotive' <<<"$features" || fail 'system image is not Android Automotive' ;;
  wear) grep -q 'android.hardware.type.watch' <<<"$features" || fail 'system image is not Wear OS' ;;
esac
# The SDK must not launch its own host adb, generate a different identity, or
# ask the user to approve that identity. Check before our deliberate bad-key test.
[[ ! -f /android-home/.android/adbkey ]] || fail 'internal SDK adb generated an untrusted private key'
foreground=$(adb_call farm -s "$transport" shell dumpsys activity activities)
! grep -Eq '(mResumedActivity|topResumedActivity).*UsbDebuggingActivity' <<<"$foreground" || fail 'USB debugging confirmation is visible at startup'
adb_call stranger connect "$transport" >/dev/null 2>&1 || true
unauthorized=0
for ((n=0;n<20;n++)); do
  devices=$(adb_call stranger devices)
  if grep -Eq "^${transport//./\\.}[[:space:]]+device([[:space:]]|$)" <<<"$devices"; then fail 'untrusted ADB key received device access'; fi
  if grep -Eq "^${transport//./\\.}[[:space:]]+unauthorized([[:space:]]|$)" <<<"$devices"; then unauthorized=1; break; fi
  sleep .5
done
(( unauthorized == 1 )) || fail 'untrusted ADB client did not report unauthorized'
# SDK versions expose different radio diagnostics and some mask the SIM
# number. Report observations only, never raw IDs, service dumps or secrets.
if [[ -n "${RDF_RADIO_ADB_PORT:-}" ]]; then
  wifi=unconfirmed bluetooth=unconfirmed sim=unconfirmed
  printf -v wlan '02:%02X:%02X:00:00:00' "$(((RDF_RADIO_ADB_PORT-1) >> 8))" "$(((RDF_RADIO_ADB_PORT-1) & 255))"
  if adb_call farm -s "$transport" shell dumpsys wifi 2>/dev/null | grep -iF "$wlan" >/dev/null; then wifi=confirmed; fi
  if address=$(adb_call farm -s "$transport" shell settings get secure bluetooth_address 2>/dev/null); then
    address=${address//$'\r'/}
    if [[ "${address^^}" == "$RDF_RADIO_BT" ]]; then bluetooth=confirmed; fi
  fi
  if [[ -z "${RDF_RADIO_PHONE:-}" ]]; then
    sim=omitted
  else
    # A cold boot can announce sys.boot_completed before the modem loads
    # its SIM. Only the image check waits for it, never a user's session.
    deadline=$((SECONDS + 15))
    while (( SECONDS < deadline )); do
      if adb_call farm -s "$transport" shell dumpsys isub 2>/dev/null |
          grep -E "number=\+?${RDF_RADIO_PHONE}([^0-9]|$)" >/dev/null; then
        sim=confirmed
        break
      fi
      state=$(adb_call farm -s "$transport" shell getprop gsm.sim.state 2>/dev/null) || break
      [[ "$state" != ABSENT* && "$state" != LOADED* ]] || break
      sleep 2
    done
  fi
  printf 'RDF_RADIOS Wi-Fi=%s Bluetooth=%s SIM=%s\n' "$wifi" "$bluetooth" "$sim"
fi
printf 'RDF_VALIDATION {"version":1,"bootCompleted":true,"adbSecure":true,"adbPromptFree":true,"unauthorizedAdb":true,"rendererVerified":true,"deviceVerified":true,"resourcesVerified":true,"bootSeconds":%s}\n' "$boot_seconds"
