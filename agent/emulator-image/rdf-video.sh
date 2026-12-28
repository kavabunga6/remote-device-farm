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
  local mode=$1 lib=$2 driver=$3 ipv6=$4 sdk=$5 tested=0
  emulator_env=()
  video_args=()
  # SwiftShader still uses the QEMU modem, independently of NVDEC and X11.
  if [[ $mode == off ]]; then
    configure_emulator_preload "$lib" "$ipv6" 0
    return 0
  fi
  [[ ${ANDROID_EMU_MEDIA_DECODER_CUDA_VPX-0} == 1 || ${VP9_PLAYBACK-} == nvdec-gles ]] || return 0
  [[ $mode == nvidia && -r $lib/libnvcuvid.so && -r $driver/libnvcuvid.so.1 ]] || return 0
  # The compatibility profile changes the guest graphics API. Never apply
  # that change implicitly, to a saved disk or to an untested SDK.
  if fresh_video_boot && [[ -z ${LD_PRELOAD-} && -r $lib/x11-threads.so && -r $sdk/source.properties ]] &&
     grep -Eq '^Pkg\.Revision[[:space:]]*=[[:space:]]*37\.2\.12[[:space:]]*$' "$sdk/source.properties"; then
    tested=1
  fi
  if [[ ${VP9_PLAYBACK-} == nvdec-gles && $tested == 1 && ${ANDROID_EMU_MEDIA_DECODER_CUDA_VPX-1} == 1 ]]; then
    emulator_env+=(ANDROID_EMU_MEDIA_DECODER_CUDA_VPX=1)
    video_args=(-feature -Vulkan)
  elif [[ ${ANDROID_EMU_MEDIA_DECODER_CUDA_VPX-0} != 1 ]]; then
    return 0
  fi
  emulator_env+=("LD_LIBRARY_PATH=$lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}")
  configure_emulator_preload "$lib" "$ipv6" "$tested"
}
