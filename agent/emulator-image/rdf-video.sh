#!/usr/bin/env bash
# Sourced by rdf-emulator. Only the emulator child gets these library paths.
# Do not change the environment of the ADB gate, Xorg or socat.
only_ipv6_loopback() {
  local table=$1 address index bits scope flags name found=0
  [[ -r $table ]] || return 1
  while read -r address index bits scope flags name; do
    [[ $name == lo && $address == 00000000000000000000000000000001 ]] || return 1
    found=1
  done < "$table"
  (( found ))
}

# The UI allocates an avd-v1 volume before the user decides whether to
# keep the device. Trust the layout check under the writer lock: a retry can
# find an existing disk even when RDF_REQUIRE_EXISTING is still zero.
fresh_video_boot() {
  [[ -z ${RDF_PERSISTENCE-} ]] && return 0
  [[ $RDF_PERSISTENCE == avd-v1 && ${RDF_REQUIRE_EXISTING-} == 0 &&
     ${initialize_avd-} == yes && ${force_cold-} == yes ]]
}

compatible_video_sdk() {
  local revision='37\.2\.12'
  # On 37.3.10 only opt in to the combined NVDEC/GLES path. Preserve the
  # existing behavior of a raw CUDA decoder override without VP9_PLAYBACK.
  if [[ ${VP9_PLAYBACK-} == nvdec-gles ]]; then revision='37\.(2\.12|3\.10)'; fi
  grep -Eq "^Pkg\\.Revision[[:space:]]*=[[:space:]]*$revision[[:space:]]*$" "$1/source.properties"
}

configure_emulator_preload() {
  local lib=$1 ipv6=$2 x11=$3 preload=
  [[ -z ${LD_PRELOAD-} ]] || return 0
  if [[ -r $lib/modem-loopback.so ]] && only_ipv6_loopback "$ipv6"; then
    preload=$lib/modem-loopback.so
  fi
  if [[ $x11 == 1 ]]; then preload=${preload:+$preload:}$lib/x11-threads.so; fi
  if [[ -n $preload ]]; then emulator_env+=("LD_PRELOAD=$preload"); fi
}

configure_video() {
  local mode=$1 lib=$2 driver=$3 ipv6=$4 sdk=$5 x11=0
  local decoder=${ANDROID_EMU_MEDIA_DECODER_CUDA_VPX-0}
  emulator_env=()
  video_args=()
  case "$mode" in off|dri|nvidia) ;; *) return 0 ;; esac
  if [[ $mode == nvidia && -r $lib/libnvcuvid.so && -r $driver/libnvcuvid.so.1 &&
        ( $decoder == 1 || ( ${VP9_PLAYBACK-} == nvdec-gles && ! -v ANDROID_EMU_MEDIA_DECODER_CUDA_VPX ) ) ]]; then
    # Never switch a saved disk or an untested SDK to a different graphics API.
    if fresh_video_boot && [[ -z ${LD_PRELOAD-} && -r $lib/x11-threads.so && -r $sdk/source.properties ]] &&
       compatible_video_sdk "$sdk"; then
      x11=1
      if [[ ${VP9_PLAYBACK-} == nvdec-gles ]]; then
        decoder=1
        emulator_env+=(ANDROID_EMU_MEDIA_DECODER_CUDA_VPX=1)
        video_args=(-feature -Vulkan)
      fi
    fi
    if [[ $decoder == 1 ]]; then emulator_env+=("LD_LIBRARY_PATH=$lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"); fi
  fi
  # QEMU connects to the modem even when hardware decoding is disabled.
  configure_emulator_preload "$lib" "$ipv6" "$x11"
}
