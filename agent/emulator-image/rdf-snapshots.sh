#!/usr/bin/env bash
# Sourced by rdf-emulator. Snapshot state belongs to this AVD, never to the
# image or host. The agent has already pinned the digest and verified ownership.
parse_snapshot_options() {
  local LC_ALL=C flag
  quick_boot=${RDF_QUICK_BOOT:-0}
  manual_snapshots=${RDF_SNAPSHOTS:-0}
  snapshot_name=${RDF_SNAPSHOT:-}
  boot_args=(-no-snapshot)
  force_cold=yes
  [[ "$quick_boot" =~ ^[01]$ && "$manual_snapshots" =~ ^[01]$ ]] || fail "invalid snapshot switches"
  if [[ -n "$snapshot_name" ]]; then
    [[ "$snapshot_name" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$ && "$manual_snapshots" == 1 &&
       "$quick_boot" == 0 && "${RDF_REQUIRE_EXISTING:-}" == 1 ]] || fail "invalid snapshot restore"
  fi
  if [[ "$quick_boot" == 1 || "$manual_snapshots" == 1 ]]; then
    [[ "${RDF_PERSISTENCE:-}" == avd-v1 && "${RDF_REQUIRE_EXISTING:-}" =~ ^[01]$ ]] ||
      fail "snapshots require a persistent AVD"
    force_cold=no
  fi
  for flag in "${extra[@]}"; do
    case "$flag" in
      -snapshot*|-snapstorage|-force-snapshot-load|-no-snapstorage) fail "snapshot arguments are set by the farm" ;;
      -no-snapshot*|-wipe-data|-change-language|-change-country)
        [[ "$force_cold" == yes ]] || fail "incompatible snapshot argument $flag" ;;
    esac
  done
}

snapshot_present() {
  local dir="$snapshot_root/$1" file
  [[ -d "$dir" && ! -L "$dir" ]] || return 1
  # The SDK loader reads both streams. A mapped RAM file alone may
  # already exist before the first successful save.
  [[ ! -L "$dir/ram.img" && ! -e "$dir/ram.img.dirty" && ! -L "$dir/ram.img.dirty" ]] || return 1
  for file in "$dir/snapshot.pb" "$dir/ram.bin" "$dir/textures.bin"; do
    [[ -f "$file" && ! -L "$file" && -s "$file" ]] || return 1
  done
}

write_receipt() {
  local tmp
  tmp=$(mktemp "$persistent_dir/.snapshot-XXXXXX") &&
    printf '%s\n' "$2" > "$tmp" &&
    mv -fT -- "$tmp" "$1"
}

# The SDK can silently cold-boot when -snapshot is invalid. Probe with the
# same graphics and window settings as the real launch, then require a load.
check_named_snapshot() {
  local result
  result=$(timeout --kill-after=2s 15s "$EMULATOR" "${emulator_args[@]}" \
    -read-only -no-snapshot-save -check-snapshot-loadable "$1") &&
    [[ "$result" =~ (^|[[:space:]])Loadable([[:space:]]|$) && "$result" != *"Not loadable"* ]]
}

quick_receipt() {
  local hash
  snapshot_present default_boot || return 1
  hash=$(sha256sum < "$snapshot_root/default_boot/snapshot.pb") || return 1
  printf '%s %s' "$binding" "${hash%% *}"
}

# A key or GPU change must not prevent a normal cold boot of the disk.
# Never rebind old snapshots to a new guest. The agent still allows listing
# and deleting them; a subsequent launch can bind an empty set again.
prepare_manual_snapshots() {
  local manual="$persistent_dir/.manual-binding"
  boot_args=(-no-snapshot-load -no-snapshot-save)
  if [[ -n "$snapshot_name" ]]; then
    snapshot_present "rdf_$snapshot_name" || fail "named snapshot missing or incomplete"
  fi
  if [[ -f "$manual" && ! -L "$manual" && "$(<"$manual")" == "$binding" ]]; then
    return 0
  fi
  [[ -z "$snapshot_name" ]] || fail "snapshot configuration changed"
  if compgen -G "$snapshot_root/rdf_*" >/dev/null; then
    touch "$snapshot_readonly"
    echo 'rdf-emulator: manual snapshot configuration changed; delete incompatible snapshots and restart to save' >&2
  else
    write_receipt "$manual" "$binding"
  fi
}

# Called only under the volume's writer lock. The marker is consumed before
# *every* boot, including cold starts, so a crash cannot roll back userdata.
prepare_snapshots() {
  local previous="" ini="$AVD_HOME/rdf.avd/config.ini"
  quick_marker="$persistent_dir/.quick-ready"
  snapshot_root="$AVD_HOME/rdf.avd/snapshots"
  if [[ "$force_cold" == no ]]; then
    [[ ! -L "$AVD_HOME" && ! -L "$AVD_HOME/rdf.avd" && ! -L "$ini" && ! -L "$snapshot_root" ]] ||
      fail "unsafe snapshot directory"
    # The saved guest trusts the original public key. Do not revive that guest
    # after a key rotation. Do not write credentials into the AVD metadata.
    binding=$(printf '%s\0' "$avd_layout" "$key" "$gpu" "${extra[@]}" | sha256sum)
    binding=${binding%% *}
    if [[ "$manual_snapshots" == 1 ]]; then prepare_manual_snapshots; fi
    # An AVD first created with a clean boot may opt in later. The SDK
    # overrides command-line snapshot flags when this setting remains yes.
    if grep -qx 'fastboot.forceColdBoot=yes' "$ini"; then
      sed -i 's/^fastboot\.forceColdBoot=yes$/fastboot.forceColdBoot=no/' "$ini"
    fi
    if [[ -n "$snapshot_name" ]]; then
      check_named_snapshot "rdf_$snapshot_name" || fail "named snapshot incompatible"
      boot_args=(-snapshot "rdf_$snapshot_name" -force-snapshot-load -no-snapshot-save)
    elif [[ "$quick_boot" == 1 ]]; then
      # The SDK launcher otherwise kills its QEMU child after 20 seconds,
      # even when it is still flushing the VM state on a slow volume.
      export ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL=105
      boot_args=(-no-snapshot-load)
      if [[ "$RDF_REQUIRE_EXISTING" == 1 && -f "$quick_marker" && ! -L "$quick_marker" ]] &&
          previous=$(quick_receipt) && [[ "$(<"$quick_marker")" == "$previous" ]]; then
        boot_args=()
      else
        echo 'rdf-emulator: no current Quick Boot snapshot; booting cold'
      fi
    fi
  fi
  if [[ -e "$quick_marker" || -L "$quick_marker" ]]; then
    rm -f -- "$quick_marker"
    sync -f "$persistent_dir"
  fi
}

# Keep the renderer alive until the emulator has flushed its state. A stale
# snapshot.pb (e.g. stop while booting) is never treated as a successful save.
stop_quick_boot() {
  local pid=$1 before after
  before=$(quick_receipt) || before=""
  kill -TERM "$pid" 2>/dev/null || return 0
  # The signal can interrupt wait -n with errexit disabled. Check the flush
  # and atomic rename explicitly before authorizing a future resume.
  if wait "$pid" && after=$(quick_receipt) && [[ "$before" != "$after" ]] &&
      sync -f "$persistent_dir" && write_receipt "$quick_marker" "$after"; then
    return 0
  fi
  echo 'rdf-emulator: Quick Boot save not confirmed; next boot will be cold' >&2
}
