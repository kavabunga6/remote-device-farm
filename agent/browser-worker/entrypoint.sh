#!/bin/bash
set -euo pipefail

export DISPLAY=:99
children=()
cleanup() {
    trap '' TERM INT
    local pid running deadline=$((SECONDS + 8))
    for pid in "${children[@]}"; do
        kill -TERM -- "-$pid" 2>/dev/null || true
    done
    while (( SECONDS < deadline )); do
        running=0
        for pid in "${children[@]}"; do
            if kill -0 -- "-$pid" 2>/dev/null; then running=1; fi
        done
        if (( running == 0 )); then break; fi
        sleep 0.1
    done
    for pid in "${children[@]}"; do
        kill -KILL -- "-$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
# Separate child groups let cleanup include browser/WM descendants.
set -m

case "${RDF_BROWSER_NAME:-chromium}" in
    chromium|chrome) driver=(/usr/bin/chromedriver --port=4444 --allowed-ips= --allowed-origins=http://localhost:4444) ;;
    edge) driver=(/usr/bin/msedgedriver --port=4444 --allowed-ips=) ;;
    firefox) driver=(/usr/local/bin/geckodriver --host 0.0.0.0 --port 4444 --allow-hosts localhost 127.0.0.1 '[::1]') ;;
    *) printf '%s\n' 'Unsupported RDF_BROWSER_NAME' >&2; exit 64 ;;
esac
if [[ ! -x "${driver[0]}" ]]; then
    printf '%s\n' 'Configured browser driver is not installed' >&2
    exit 69
fi

desktop_size="$(python3 /opt/browser-worker/video.py --desktop-size)"
Xvfb :99 -screen 0 "${desktop_size}x24" -nolisten tcp -ac &
children+=("$!")
deadline=$((SECONDS + 15))
until timeout 2s xdpyinfo -display :99 >/dev/null 2>&1; do
    if ! kill -0 "${children[0]}" 2>/dev/null || (( SECONDS >= deadline )); then
        printf '%s\n' 'Display failed to become accessible' >&2
        exit 1
    fi
    sleep 0.1
done
openbox --sm-disable &
children+=("$!")
python3 /opt/browser-worker/desktop.py &
children+=("$!")
"${driver[@]}" &
children+=("$!")

# Poll all PIDs, including children that may have exited during startup.
while true; do
    for pid in "${children[@]}"; do
        if ! kill -0 "$pid" 2>/dev/null; then
            status=0
            wait "$pid" || status=$?
            if (( status == 0 )); then status=1; fi
            exit "$status"
        fi
    done
    sleep 0.1
done
