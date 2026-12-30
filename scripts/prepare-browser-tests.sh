#!/usr/bin/env bash
# Run from frontend/ on the Ubuntu CI runner after npm ci.
set -euo pipefail

# Use the full Chrome channel (H.264) already installed on hosted runners.
if ! /opt/google/chrome/chrome --version; then
  npx playwright install --with-deps chrome
fi

case "${1:-}" in
  api) exit 0 ;;
  media) ;;
  */*)
    # Playwright assigns whole files dynamically as the suite grows.
    # Only the recording tests decode downloaded files with FFmpeg.
    tests=$(npx playwright test --shard="$1" --list --reporter=list)
    if [[ "$tests" != *touch-capture.spec.ts* ]]; then exit 0; fi
    ;;
  *) echo "Expected api, media or a Playwright shard (index/total)" >&2; exit 2 ;;
esac

if ! command -v ffmpeg || ! command -v ffprobe; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends ffmpeg
fi
for tool in ffmpeg ffprobe; do command -v "$tool"; done
