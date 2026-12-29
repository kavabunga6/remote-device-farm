#!/usr/bin/env bash
# SDK 37.2.12 can abort in its regular expression parser when passed
# -android-serialno. Use the same Android boot property as the SDK, with
# a fixed key and the farm's exact synthetic serial format only.
configure_serial() {
  local LC_ALL=C flag
  # Keep extra intact: it is part of the Quick Boot and snapshot binding.
  launch_extra=("${extra[@]}")
  serial_args=()
  if [[ "${extra[0]:-}" == -android-serialno ]]; then
    [[ "${extra[1]:-}" =~ ^RDF[0-9A-F]{16}$ ]] || fail "invalid farm serial"
    serial_args=(-append-userspace-opt "androidboot.serialno=${extra[1]}")
    launch_extra=("${extra[@]:2}")
  fi
  for flag in "${launch_extra[@]}"; do
    case "$flag" in
      -android-serialno|--android-serialno|-android-serialno=*|--android-serialno=*|-android_serialno*|--android_serialno*)
        fail "serial is set by the farm" ;;
      -append-userspace-opt*|--append-userspace-opt*|-append_userspace_opt*|--append_userspace_opt*)
        fail "boot properties are set by the farm" ;;
    esac
  done
}

# Only the ADB listener on loopback varies. The emulator console remains on
# 5556, and the authenticated management endpoint remains on eth0:5555.
configure_radios() {
  local LC_ALL=C kind=$1
  radio_args=()
  radio_binding=
  adb_loopback_port=5557
  if [[ ! -v RDF_RADIO_ADB_PORT && ! -v RDF_RADIO_BT && ! -v RDF_RADIO_PHONE ]]; then
    return 0
  fi
  [[ "${RDF_RADIO_ADB_PORT:-}" =~ ^[23][0-9]{3}[13579]$ ]] &&
    (( RDF_RADIO_ADB_PORT <= 32767 )) || fail "invalid radio ADB port"
  [[ "${RDF_RADIO_BT:-}" =~ ^06(:[0-9A-F]{2}){5}$ ]] || fail "invalid virtual Bluetooth address"
  if [[ "$kind" == phone ]]; then
    [[ "${RDF_RADIO_PHONE:-}" =~ ^1555521[0-9]{4}$ ]] || fail "invalid simulated phone number"
    radio_args=(-phone-number "$RDF_RADIO_PHONE")
  elif [[ -v RDF_RADIO_PHONE ]]; then
    fail "simulated phone numbers require a phone profile"
  fi
  adb_loopback_port=$RDF_RADIO_ADB_PORT
  # Include the settings in the existing disk and snapshot compatibility check.
  # Disks created before this feature retain the exact previous layout string.
  radio_binding=$(printf '%s\0' "$adb_loopback_port" "$RDF_RADIO_BT" "${RDF_RADIO_PHONE:-}" | sha256sum)
  radio_binding=" radios-v1:${radio_binding%% *}"
}

# Called only in the unpublished directory of a fresh AVD. New netsimd
# versions read this per-device file. Older versions can ignore it.
initialize_bluetooth() {
  [[ -n "${RDF_RADIO_BT:-}" ]] || return 0
  # The emulated HCI controller in SDK 37.2 exposes netsim octets to
  # Android in reverse order. RDF_RADIO_BT is the Android-facing value.
  local a b c d e f
  IFS=: read -r a b c d e f <<< "$RDF_RADIO_BT"
  (umask 077; set -C; printf 'bluetooth.address = %s\n' "$f:$e:$d:$c:$b:$a" > "$1/netsim.ini") ||
    fail "could not initialize virtual Bluetooth address"
}
