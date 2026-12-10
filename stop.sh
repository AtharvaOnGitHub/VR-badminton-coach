#!/usr/bin/env bash
# Stop everything, including anything left behind by a previous run.
#
# A stale service is indistinguishable from a bug: an old static server keeps
# serving old code, and every fix after that looks like it did nothing. So this
# clears the ports AND the processes by name, because a process can survive the
# shell that started it.
for P in 4178 4179 8081; do
  PID=$(lsof -ti tcp:"$P" 2>/dev/null)
  if [ -n "$PID" ]; then
    echo "  port $P  -> stopping $(echo "$PID" | tr '\n' ' ')"
    echo "$PID" | xargs kill 2>/dev/null
  fi
done
sleep 0.4
for P in 4178 4179 8081; do
  PID=$(lsof -ti tcp:"$P" 2>/dev/null)
  [ -n "$PID" ] && echo "$PID" | xargs kill -9 2>/dev/null
done
pkill -f 'relay/server.mjs'  2>/dev/null
pkill -f 'tools/serve.mjs'   2>/dev/null
pkill -f 'http.server 4178'  2>/dev/null
LEFT=""
for P in 4178 4179 8081; do lsof -ti tcp:"$P" >/dev/null 2>&1 && LEFT="$LEFT $P"; done
if [ -n "$LEFT" ]; then echo "  still held:$LEFT"; else echo "  all ports free"; fi
