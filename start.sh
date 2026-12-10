#!/usr/bin/env bash
# Shadow — brings up all three services. Ctrl-C stops every one of them.
set -uo pipefail
cd "$(dirname "$0")"

# a stamp for this run, so a stale page or bundle is visible rather than suspected
BUILD=$(date +%H%M%S)
export BUILD

IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo "127.0.0.1")
SSID=$(networksetup -getairportnetwork en0 2>/dev/null | sed 's/^.*: //')
case "$SSID" in
  *802.1x*|*eduroam*|*ASK4*|*Guest*|*guest*)
    WARN="  NOTE  \"$SSID\" is a managed network. These usually stop a phone from
        reaching a laptop at all. If the app says it cannot reach this
        machine, use the phone's hotspot instead." ;;
  *) WARN="" ;;
esac
SDK=$(node -e "console.log(require('./racket-app/package.json').dependencies.expo)" 2>/dev/null || echo "?")

# Clear anything left from a previous run rather than refusing to start.
# Refusing meant the old services kept running and kept serving the old code,
# which is indistinguishable from a fix that did nothing.
if lsof -ti tcp:4178 >/dev/null 2>&1 || lsof -ti tcp:4179 >/dev/null 2>&1 \
   || lsof -ti tcp:8081 >/dev/null 2>&1; then
  echo "  stopping what was already running..."
  ./stop.sh | sed 's/^/  /'
  sleep 0.6
fi

PIDS=()
cleanup() {
  echo ""
  echo "  stopping..."
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null; done
  # Metro spawns children that outlive the npx wrapper
  for P in 4178 4179 8081; do
    LEFT=$(lsof -ti tcp:"$P" 2>/dev/null)
    [ -n "$LEFT" ] && echo "$LEFT" | xargs kill 2>/dev/null
  done
  wait 2>/dev/null
  echo "  all stopped."
}
trap cleanup INT TERM EXIT

cat <<BANNER

  Shadow
  ------
  Court       http://localhost:4178           build $BUILD
  Relay       ws://$IP:4179
  Phone app   exp://$IP:8081          Expo SDK pin: $SDK
              the QR code for this is on the court page

  On the phone:
    1. open Expo Go and scan the QR on the court page
    2. tap Connect. The address is filled in for you
    3. choose your hand, then hold the racket out in front to calibrate

  If the phone cannot reach the laptop, this network is keeping its
  devices apart. Shared and university Wi-Fi usually does. Turn on the
  phone's hotspot, join the laptop to it, and re-run this script: it
  picks up the new address and regenerates the QR code.

BANNER

[ -n "$WARN" ] && printf '%s\n\n' "$WARN"

# the QR code and the address the phone needs, for the current network
node tools/qr.mjs || echo "  (QR generation failed; the court will still run)"

node tools/serve.mjs 4178 . >/dev/null 2>&1 &
PIDS+=($!)

# give the static server a moment, then put the court on screen
( sleep 1; open "http://localhost:4178" ) >/dev/null 2>&1 &

node relay/server.mjs &
PIDS+=($!)

# --clear so a stale bundle cannot be what the phone downloads
( cd racket-app && npx expo start --lan --clear ) &
PIDS+=($!)

wait
