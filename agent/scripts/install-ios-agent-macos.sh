#!/bin/bash
set -euo pipefail
umask 077

usage() {
  cat <<'HELP'
Usage: install-ios-agent-macos.sh [--repo PATH] [--xcode-xip PATH]
       [--server HTTPS_URL --token-file PATH] [--runtime-version VERSION]
       [--without-video | --audio] [--media-dir PATH]

Run as the macOS account that will run the agent.
--xcode-xip installs an Apple-signed Xcode archive when Xcode is absent.
--server and --token-file configure and start the agent with launchd.
--runtime-version optionally downloads and verifies an iOS runtime in advance.
--without-video skips idb and FFmpeg. --audio installs BlackHole 2ch.
--media-dir uses existing idb, idb_companion, ffmpeg and ffprobe binaries.
Without prewarming, the agent downloads runtimes when sessions request them.

Environment overrides:
  RDF_IOS_DIR          Installation directory (default: ~/.rdf-ios)
  RDF_APPIUM_VERSION   Appium version (default: 4.1.0)
  RDF_XCUITEST_VERSION XCUITest driver version (default: 13.9.1)
  DEVELOPER_DIR        Use Xcode at a non-default path
  NODE_EXTRA_CA_CERTS  Extra CA bundle for the farm's HTTPS certificate
  AGENT_IOS_TLS_PIN_FILE  Verified PEM leaf certificate for the broker connection
  NONINTERACTIVE=1     Use non-interactive sudo and Homebrew
HELP
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

absolute_file() {
  [[ -f "$1" && -r "$1" ]] || fail "File is missing or unreadable: $1"
  printf '%s/%s\n' "$(cd "$(dirname "$1")" && pwd -P)" "$(basename "$1")"
}

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
repo="$script_dir/../.."
[[ -f "$repo/agent/package-lock.json" ]] || repo="$PWD"
video=1
audio=0
xcode_xip=
server=
token_file=
runtime_version=
media_dir=
while (( $# )); do
  case "$1" in
    --repo|--xcode-xip|--server|--token-file|--runtime-version|--media-dir)
      (( $# >= 2 )) && [[ -n "$2" && "$2" != --* ]] || fail "$1 requires a value."
      case "$1" in
        --repo) repo=$2 ;;
        --xcode-xip) xcode_xip=$2 ;;
        --server) server=$2 ;;
        --token-file) token_file=$2 ;;
        --runtime-version) runtime_version=$2 ;;
        --media-dir) media_dir=$2 ;;
      esac
      shift
      ;;
    --without-video) video=0 ;;
    --audio) audio=1 ;;
    --help|-h) usage; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift
done

(( video || ! audio )) || fail '--audio requires the video stack.'
(( video )) || [[ -z "$media_dir" ]] || fail '--media-dir requires the video stack.'
[[ -z "$server" && -z "$token_file" || -n "$server" && -n "$token_file" ]] ||
  fail 'Specify --server and --token-file together.'
[[ -z "$runtime_version" || "$runtime_version" =~ ^[0-9]{1,2}\.[0-9]{1,2}(\.[0-9]{1,2})?$ ]] ||
  fail '--runtime-version needs an exact iOS version, for example 27.2.'
[[ "$(uname -s)" == Darwin ]] || fail 'The iOS agent requires macOS.'
(( EUID != 0 )) || fail 'Run as the macOS account that will run the agent.'
[[ -f "$repo/agent/package-lock.json" && -f "$repo/agent/src/ios-agent.mjs" ]] ||
  fail 'Use --repo to point at a Remote Device Farm checkout with the iOS agent.'
repo=$(cd "$repo" && pwd -P)
uid=$(/usr/bin/id -u)
domain="gui/$uid"
label=org.remote-device-farm.ios-agent
if /bin/launchctl print "$domain/$label" >/dev/null 2>&1 ||
   /usr/sbin/lsof -nP -iTCP:14722 -sTCP:LISTEN -t >/dev/null 2>&1; then
  fail "The agent service is loaded. Close active leases and stop it before reinstalling ($domain/$label)."
fi

if [[ -n "$token_file" ]]; then
  token_file=$(absolute_file "$token_file")
  mode=$(/usr/bin/stat -f '%Lp' "$token_file")
  [[ "$(/usr/bin/stat -f '%u' "$token_file")" == "$uid" ]] && (( (8#$mode & 077) == 0 )) ||
    fail 'The token file must belong to the service account and have no group or public access.'
fi
pin_file=${AGENT_IOS_TLS_PIN_FILE:-}
if [[ -n "$pin_file" ]]; then pin_file=$(absolute_file "$pin_file"); fi
ca_file=${NODE_EXTRA_CA_CERTS:-}
if [[ -n "$ca_file" ]]; then ca_file=$(absolute_file "$ca_file"); fi

node_version=24.22.3
mac_arch=$(uname -m)
case "$mac_arch" in
  arm64) node_arch=arm64; node_sha=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd ;;
  x86_64) node_arch=x64; node_sha=977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7 ;;
  *) fail "Unsupported macOS architecture: $mac_arch" ;;
esac
appium_version=${RDF_APPIUM_VERSION:-4.1.0}
xcuitest_version=${RDF_XCUITEST_VERSION:-13.9.1}
for version in "$appium_version" "$xcuitest_version"; do
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Expected an exact version, got: $version"
done

root=${RDF_IOS_DIR:-"$HOME/.rdf-ios"}
mkdir -p "$root"
root=$(cd "$root" && pwd -P)
mkdir "$root/.install-lock" 2>/dev/null || fail "Installer lock exists at $root/.install-lock."
stage=
cleanup() {
  if [[ -n "$stage" ]]; then rm -rf "$stage"; fi
  rmdir "$root/.install-lock"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stage=$(mktemp -d "$root/.install.XXXXXXXX")

export LC_ALL=C
sudo_args=()
if [[ "${NONINTERACTIVE:-}" == 1 ]]; then sudo_args=(-n); fi
run_admin() {
  if (( ${#sudo_args[@]} )); then /usr/bin/sudo "${sudo_args[@]}" "$@"; else /usr/bin/sudo "$@"; fi
}

developer_dir=${DEVELOPER_DIR:-$(/usr/bin/xcode-select -p 2>/dev/null || true)}
if [[ -z "${DEVELOPER_DIR:-}" && ! -x "$developer_dir/usr/bin/xcodebuild" ]]; then
  developer_dir=/Applications/Xcode.app/Contents/Developer
fi
if [[ ! -x "$developer_dir/usr/bin/xcodebuild" && -n "$xcode_xip" ]]; then
  [[ "$developer_dir" == /Applications/Xcode.app/Contents/Developer && ! -e /Applications/Xcode.app ]] ||
    fail 'Xcode archive installation requires an empty /Applications/Xcode.app destination.'
  xcode_xip=$(absolute_file "$xcode_xip")
  printf 'Expanding and verifying Apple Xcode\n'
  (cd "$stage" && /usr/bin/xip --expand "$xcode_xip") || fail 'Xcode archive expansion failed.'
  /usr/bin/codesign --verify --strict \
    -R='identifier "com.apple.dt.Xcode" and (anchor apple or (anchor apple generic and (certificate leaf[field.1.2.840.113635.100.6.1.9] exists or certificate leaf[subject.OU] = "59GAB85EFG")))' "$stage/Xcode.app" ||
    fail 'The expanded archive did not contain Apple-signed Xcode.'
  run_admin /bin/mv -n "$stage/Xcode.app" /Applications/Xcode.app ||
    fail 'Administrator authorization is required to install Xcode in /Applications.'
  [[ ! -e "$stage/Xcode.app" ]] || fail 'The Xcode destination appeared during installation. Check the installed version.'
fi
[[ -x "$developer_dir/usr/bin/xcodebuild" ]] ||
  fail 'Supply an Apple Xcode archive with --xcode-xip or deploy Xcode through MDM (https://developer.apple.com/download/all/).'
export DEVELOPER_DIR
DEVELOPER_DIR=$(cd "$developer_dir" && pwd -P)
if ! /usr/bin/xcodebuild -checkFirstLaunchStatus; then
  run_admin /usr/bin/env "DEVELOPER_DIR=$DEVELOPER_DIR" /usr/bin/xcodebuild -runFirstLaunch ||
    fail 'Xcode first launch requires administrator authorization and any license acceptance requested by Apple.'
fi
xcode_version=$(/usr/bin/xcodebuild -version) || fail 'Xcode cannot run on this Mac.'
/usr/bin/xcrun --find simctl >/dev/null || fail 'The selected Xcode does not provide simctl.'
/usr/bin/python3 -I -c 'import json, plistlib, zipfile' || fail 'The agent requires working /usr/bin/python3.'

node_dist="node-v$node_version-darwin-$node_arch"
node_dir="$root/$node_dist"
if [[ ! -x "$node_dir/bin/node" ]]; then
  [[ ! -e "$node_dir" ]] || fail "Incomplete Node.js installation at $node_dir."
  curl -fsSL --retry 3 "https://nodejs.org/dist/v$node_version/$node_dist.tar.gz" -o "$stage/node.tar.gz"
  printf '%s  %s\n' "$node_sha" "$stage/node.tar.gz" | /usr/bin/shasum -a 256 -c
  tar -xzf "$stage/node.tar.gz" -C "$stage"
  mv "$stage/$node_dist" "$node_dir"
fi
export PATH="$node_dir/bin:$PATH"
if [[ -n "$server" ]]; then
  if ! node -e '
    const url = new URL(process.argv[1]);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) process.exit(1);
    const token = require("node:fs").readFileSync(process.argv[2], "utf8").replace(/\r?\n$/, "");
    if (!/^[\x21-\x7e]{32,4096}$/.test(token)) process.exit(1);
  ' "$server" "$token_file" 2>/dev/null; then
    fail 'Supply a bare HTTPS farm URL and a valid one-line agent token file.'
  fi
fi
export npm_config_cache="$root/npm-cache"
export APPIUM_HOME="$root/appium-$appium_version-xcuitest-$xcuitest_version"
mkdir -p "$APPIUM_HOME" "$root/state"

printf 'Installing agent and Appium dependencies\n'
npm ci --omit=dev --prefix "$repo/agent" --no-fund
npm install --prefix "$APPIUM_HOME" --save-exact --no-fund "appium@$appium_version"
appium="$APPIUM_HOME/node_modules/.bin/appium"
drivers=$("$appium" driver list --installed --json)
installed_driver=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).xcuitest?.version ?? "")' "$drivers")
if [[ -z "$installed_driver" ]]; then
  "$appium" driver install "xcuitest@$xcuitest_version"
elif [[ "$installed_driver" != "$xcuitest_version" ]]; then
  fail "Expected XCUITest $xcuitest_version in $APPIUM_HOME, found $installed_driver."
fi

if (( audio )) && ! /usr/sbin/pkgutil --pkg-info audio.existential.BlackHole2ch >/dev/null 2>&1; then
  install_audio=1
else
  install_audio=0
fi
if (( video )) && [[ -z "$media_dir" ]]; then
  mac_major=$(/usr/bin/sw_vers -productVersion | cut -d. -f1)
  xcode_major=$(awk '/^Xcode / { split($2, version, "."); print version[1] }' <<<"$xcode_version")
  [[ "$mac_arch" == arm64 && "$mac_major" -ge 15 && "${xcode_major:-0}" -ge 26 ]] ||
    fail 'The current idb companion requires Apple Silicon, macOS 15+ and Xcode 26+. Use --without-video for a core install.'
fi
if (( video )) && [[ -z "$media_dir" ]] || (( install_audio )); then
  brew=$(command -v brew || true)
  brew=${brew:-/opt/homebrew/bin/brew}
  if [[ ! -x "$brew" ]]; then
    curl -fsSL --retry 3 https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh -o "$stage/homebrew.sh"
    /bin/bash "$stage/homebrew.sh"
  fi
  if (( video )) && [[ -z "$media_dir" ]]; then
    "$brew" tap meta/fb
    if "$brew" help trust >/dev/null 2>&1; then "$brew" trust meta/fb; fi
    "$brew" install ffmpeg meta/fb/idb
    media_dir="$("$brew" --prefix)/bin"
  fi
  if (( install_audio )); then "$brew" install --cask blackhole-2ch; fi
fi

if (( video )); then
  [[ -d "$media_dir" ]] || fail "Media tools directory does not exist: $media_dir"
  media_dir=$(cd "$media_dir" && pwd -P)
  idb="$media_dir/idb"
  ffmpeg="$media_dir/ffmpeg"
  [[ -x "$idb" && -x "$media_dir/idb_companion" && -x "$ffmpeg" && -x "$media_dir/ffprobe" ]] ||
    fail "Expected idb, idb_companion, ffmpeg and ffprobe in $media_dir."
  "$idb" video-stream --help | grep -F mjpeg >/dev/null || fail 'idb must support MJPEG video streaming.'
  "$media_dir/idb_companion" --version
  "$ffmpeg" -hide_banner -encoders 2>/dev/null | grep -F h264_videotoolbox >/dev/null ||
    fail 'FFmpeg needs the h264_videotoolbox encoder.'
  "$ffmpeg" -hide_banner -devices 2>/dev/null | grep -F avfoundation >/dev/null ||
    fail 'FFmpeg needs the AVFoundation input device.'
fi

{
  printf 'export PATH=%q:$PATH\n' "$node_dir/bin"
  printf 'export DEVELOPER_DIR=%q\n' "$DEVELOPER_DIR"
  printf 'export AGENT_STATE_DIR=%q\n' "$root/state"
  printf 'export AGENT_IOS_APPIUM_HOME=%q\n' "$APPIUM_HOME"
  printf 'export AGENT_IOS_APPIUM_PATH=%q\n' "$appium"
  printf 'export AGENT_IOS_ISOLATION=trusted-lab-only\n'
  printf 'unset AGENT_IOS_SIMULATOR_UDID\n'
  if [[ -n "$server" ]]; then printf 'export AGENT_SERVER_URL=%q\n' "$server"; fi
  if [[ -n "$pin_file" ]]; then printf 'export AGENT_IOS_TLS_PIN_FILE=%q\n' "$pin_file"; fi
  if [[ -n "$ca_file" ]]; then printf 'export NODE_EXTRA_CA_CERTS=%q\n' "$ca_file"; fi
  if (( video )); then
    printf 'export AGENT_IOS_IDB_PATH=%q\n' "$idb"
    printf 'export AGENT_IOS_FFMPEG_PATH=%q\n' "$ffmpeg"
  else
    printf 'unset AGENT_IOS_IDB_PATH AGENT_IOS_FFMPEG_PATH AGENT_IOS_AUDIO_LOOPBACK\n'
  fi
} > "$stage/agent.env"
mv -f "$stage/agent.env" "$root/agent.env"

printf 'Agent environment: %s/agent.env\n' "$root"

check_inventory() {
  /usr/bin/xcrun simctl list runtimes --json > "$stage/runtimes.json" ||
    fail 'CoreSimulator is not reachable from this shell. Run under the macOS service account in a session with CoreSimulator access.'
}
runtime_installed() {
  /usr/bin/python3 -I -c 'import json, sys
with open(sys.argv[1]) as source:
    runtimes = json.load(source)["runtimes"]
sys.exit(not any(r.get("isAvailable") and r.get("version") == sys.argv[2]
    and r.get("identifier", "").startswith("com.apple.CoreSimulator.SimRuntime.iOS-") for r in runtimes))' "$stage/runtimes.json" "$runtime_version"
}

check_inventory
if [[ -n "$runtime_version" ]] && ! runtime_installed; then
  printf 'Downloading iOS Runtime %s\n' "$runtime_version"
  /usr/bin/xcrun xcodebuild -downloadPlatform iOS -buildVersion "$runtime_version" ||
    fail "Xcode could not download iOS Runtime $runtime_version."
  check_inventory
  runtime_installed || fail "iOS Runtime $runtime_version was downloaded but is unavailable in CoreSimulator."
fi

node "$repo/agent/scripts/prepare-ios-simulator.mjs" "$runtime_version"

if [[ -z "$server" ]]; then
  printf 'CoreSimulator is reachable. Pass --server and --token-file to start the service.\n'
  exit 0
fi
/bin/launchctl print "$domain" >/dev/null 2>&1 ||
  fail 'The local macOS service account needs an active login session to load its LaunchAgent.'

launcher="$root/run-agent.sh"
job="$HOME/Library/LaunchAgents/$label.plist"
{
  printf '#!/bin/bash\nset -euo pipefail\n'
  printf 'source %q\n' "$root/agent.env"
  printf 'AGENT_TOKEN=$(/bin/cat %q)\nexport AGENT_TOKEN\n' "$token_file"
  printf 'exec %q %q\n' "$node_dir/bin/node" "$repo/agent/src/ios-agent.mjs"
} > "$stage/run-agent.sh"
/bin/chmod 700 "$stage/run-agent.sh"
mv -f "$stage/run-agent.sh" "$launcher"
/usr/bin/python3 -I - "$stage/agent.plist" "$label" "$launcher" "$repo/agent" "$root/agent.log" <<'PY'
import plistlib
import sys

file, label, launcher, work, log = sys.argv[1:]
with open(file, "wb") as target:
    plistlib.dump({"Label": label, "ProgramArguments": [launcher], "WorkingDirectory": work,
                   "ProcessType": "Interactive", "RunAtLoad": True, "KeepAlive": {"SuccessfulExit": False}, "ThrottleInterval": 15,
                   "StandardOutPath": log, "StandardErrorPath": log}, target)
PY
/usr/bin/plutil -lint "$stage/agent.plist"
mkdir -p "$(dirname "$job")"
mv -f "$stage/agent.plist" "$job"
/bin/launchctl bootstrap "$domain" "$job" ||
  fail "Could not load $label. The macOS service account needs an active GUI login session."
/bin/launchctl print "$domain/$label" >/dev/null ||
  fail "launchd did not register $label."
printf 'Agent loaded in launchd. Verify node registration on the farm. Log: %s/agent.log\n' "$root"
