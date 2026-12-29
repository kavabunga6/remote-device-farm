#!/usr/bin/env bash
# Sourced only by a trusted avd-v1 image. The mounted filesystem contains
# the AVD and SD card, never ADB keys, console tokens, or the user's home.
prepare_persistent_avd() {
  local root=$1 required free
  [[ -d "$root" && ! -L "$root" ]] || fail "missing AVD volume"
  exec 9>"$root/.writer"
  flock -n 9 || fail "AVD volume is already in use"

  persistent_dir="$root/device"
  AVD_HOME="$persistent_dir/avd"
  export ANDROID_AVD_HOME="$AVD_HOME"
  SDCARD="$persistent_dir/sdcard.img"
  avd_layout="$rel $device ${width}x${height}@$density $data $sdcard $ram $cores${radio_binding:-}"

  # Check the real volume filesystem, which may differ from the agent's root.
  # Keep a 1 GiB floor when resuming an existing disk. Before the first boot,
  # also allow for the complete data partition and SD image.
  required=1024
  if [[ "${quick_boot:-0}" == 1 ]]; then required=$((required + ram)); fi
  if [[ ! -s "$AVD_HOME/rdf.avd/userdata-qemu.img" ]]; then
    [[ "$RDF_REQUIRE_EXISTING" == 0 ]] || fail "missing persistent Android userdata"
    required=$((required + data + sdcard))
  fi
  free=$(df -Pk "$root" | awk 'NR == 2 {print $4}')
  [[ "$free" =~ ^[0-9]+$ ]] && (( free >= required * 1024 )) || fail "insufficient space on AVD volume"

  if [[ -e "$persistent_dir" || -L "$persistent_dir" ]]; then
    [[ -d "$persistent_dir" && ! -L "$persistent_dir" && -s "$persistent_dir/layout" &&
       "$(<"$persistent_dir/layout")" == "$avd_layout" && -s "$AVD_HOME/rdf.ini" &&
       -s "$AVD_HOME/rdf.avd/config.ini" ]] || fail "persistent AVD is incomplete or incompatible"
    [[ "$sdcard" == 0 || -s "$SDCARD" ]] || fail "missing persistent SD card"
    initialize_avd=no
    return
  fi

  # Only this unpublished staging directory can be discarded after an
  # interrupted mksdcard. Once published, no run recreates the AVD or SD card.
  pending_dir="$root/.initializing"
  rm -rf -- "$pending_dir"
  (umask 077; mkdir -- "$pending_dir")
  avd_output="$pending_dir/avd"
  sd_output="$pending_dir/sdcard.img"
}

publish_persistent_avd() {
  printf '%s\n' "$avd_layout" > "$pending_dir/layout"
  mv -T -- "$pending_dir" "$persistent_dir"
}
