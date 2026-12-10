#!/usr/bin/env bash
# The whole chain: the real court page, the real phone app, the real relay.
#
# Every other suite fakes one end. This one fakes neither, which is the only way
# to see a fault that lives in how the two talk to each other.
set -uo pipefail
export NODE_OPTIONS="--no-warnings"
cd "$(dirname "$0")"
OUT="${TMPDIR:-/tmp}/shadow-racket-web"
rm -rf "$OUT"
echo "  building the phone app for the browser..."
( cd racket-app && npx expo export --platform web --output-dir "$OUT" ) >/dev/null 2>&1 \
  || { echo "  web export failed"; exit 1; }
node tools/e2e-check.mjs "$OUT"
