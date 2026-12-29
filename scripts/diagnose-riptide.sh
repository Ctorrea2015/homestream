#!/usr/bin/env bash
# One-shot Riptide -> swarm shim -> StreamServer chain check on the Pi.
set -u
echo "=== services ==="
systemctl status riptide swarm-shim --no-pager -l | grep -E 'Active:|ExecStart:'
echo "=== disk ==="
df -h / | tail -1
echo "=== health ==="
curl -s -m 5 http://127.0.0.1:3031/ ; echo
curl -s -m 5 http://127.0.0.1:3032/ ; echo
echo "=== config ==="
grep -E 'backend|swarmUrl|seederGate|minSeeders' ~/homestream/custom-engine/riptide-config.json
cat ~/homestream/.data/riptide.json 2>/dev/null || echo "no .data/riptide.json (auto-detect active)"
echo "=== add Sintel via Riptide (seeder gate runs here) ==="
HASH=08ada5a7a6183aae1e09d831df6748d566095a10
curl -s -m 45 -X POST "http://127.0.0.1:3031/torrents?overwrite=true" \
  -H 'Content-Type: text/plain' -d "magnet:?xt=urn:btih:$HASH" ; echo
echo "=== shim torrents ==="
curl -s -m 10 http://127.0.0.1:3032/torrents ; echo
echo "=== stream chain (Riptide 302 -> shim 302 -> StreamServer 206) ==="
curl -s -L -m 30 -r 0-15 -o /tmp/hs-stream-test.bin \
  -w 'status=%{http_code} size=%{size_download} final=%{url_effective}\n' \
  "http://127.0.0.1:3031/torrents/$HASH/stream/0"
head -c 16 /tmp/hs-stream-test.bin | od -An -tx1 | head -2
echo "=== cleanup ==="
curl -s -m 10 -X POST "http://127.0.0.1:3031/torrents/$HASH/delete" ; echo
