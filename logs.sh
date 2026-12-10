#!/usr/bin/env bash
# Show this session's log. Everything from the court, the phone and the relay
# lands in one file as it happens, so there is nothing to copy out of a browser.
#
#   ./logs.sh           the newest session
#   ./logs.sh -f        follow it live
#   ./logs.sh -e        only the warnings and errors
cd "$(dirname "$0")"
F=$(ls -t recordings/session-*.log 2>/dev/null | head -1)
[ -z "$F" ] && { echo "  no session yet. Start the court and the relay with ./start.sh"; exit 0; }
echo "  $F"
echo
case "${1:-}" in
  -f) tail -f "$F" ;;
  -e) grep -E "  (warn|error) " "$F" || echo "  nothing went wrong" ;;
  *)  cat "$F" ;;
esac
