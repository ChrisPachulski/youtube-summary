#!/bin/bash
# Keeps the iPhone summary server up. agent-tools.sh runs this at boot; a second run does nothing.
D=/mnt/user/appdata/yt-phone
exec 9>"$D/.lock"
flock -n 9 || exit 0
while :; do
  YT_HOST=$(tailscale ip -4 | head -1) /usr/local/bin/node "$D/server.mjs" >>"$D/server.log" 2>&1
  sleep 30
done
