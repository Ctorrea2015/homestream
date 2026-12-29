# Riptide — HomeStream's custom streaming engine

Riptide is a torrent engine that speaks **rqbit's exact HTTP API**, so HomeStream works unchanged (`lib/rqbit.js` verified against it end-to-end). Point HomeStream at it:

```json
// .data/rqbit.json
{ "host": "http://127.0.0.1:3031" }
```

Run it:

```bash
cd ~/homestream/custom-engine
node riptide.mjs
```

Make Riptide engine #1 by enabling it:

```json
// .data/riptide.json
{ "enabled": true, "host": "http://127.0.0.1:3031" }
```

With that file, the ⚡ Auto resolver tries **Riptide first**, then falls back to the stock rqbit daemon, then qB, then WebTorrent. Remove the file (or set `enabled: false`) to go back to rqbit-first.

## Streaming priority (Tier 1)

Riptide adds playhead-first streaming on top of its qB backend, adapted from
TorrentPlayer's pure prioritization policy (`custom-engine/priorityPlan.js`,
MIT OR Apache-2.0):

- Every added torrent enables qB's `sequentialDownload` + `firstLastPiecePrio`
  so the playhead and container indexes (MP4 `moov` / MKV Cues at either end)
  arrive before the rest of the file.
- File focus uses qB's real `/api/v2/torrents/filePrio` endpoint (priority 3 for
  the watched file, 0 for all others).
- Range reads update a per-torrent playhead/byte-rate estimate; seeks (jump >
  8 MiB or backwards) are logged and re-apply file focus. `curl
  http://127.0.0.1:3031/` reports active playback plans under `playbacks`.

## Tier 2 — TorrentPlayer swarm backend (optional)

`custom-engine/swarm-shim` is a headless Rust bridge over TorrentPlayer's
`torrentplayer-swarm` engine (MIT OR Apache-2.0), exposing Riptide's
librqbit-compatible HTTP API on port 3032. Unlike qB, it has exact piece
deadlines, cancel-on-seek, adaptive per-peer queues, and faster DHT discovery.

Build on the Pi (Rust 1.90+, ~20–60 min first compile):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
cd ~/homestream/custom-engine
git clone https://github.com/torrentplayer/torrentplayer.git tp-src
(cd tp-src && git checkout a4533bc6a5df572bd58dfb54a7ba568c013e25f3)
cd swarm-shim
bash build-in-workspace.sh   # builds inside tp-src so vendored patches apply

sudo cp ~/homestream/custom-engine/swarm-shim.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now swarm-shim
curl -s http://127.0.0.1:3032/     # {"engine":"TorrentPlayerSwarm", ...}
```

Then opt Riptide into the swarm backend (qB stays available by switching back
`"backend": "qb"`):

```bash
python3 - <<'PY'
import json
p = "/home/ctorres19956/homestream/custom-engine/riptide-config.json"
d = json.load(open(p)); d["backend"] = "swarm"; json.dump(d, open(p, "w"), indent=4)
PY
sudo systemctl restart riptide
curl -s http://127.0.0.1:3031/     # features includes "torrentplayer-swarm"
```

Every HTTP Range seek on `/torrents/{hash}/stream/{idx}` calls
`Playback::update()`, moving the deadline scheduler's playhead immediately;
`StreamServer` serves verified pieces only, so playback never reads sparse
zero-holes.

## Auto-start on boot (systemd)

A `nohup` process dies on reboot — install the included service so Riptide always comes back:

```bash
# one-time install (on the Pi)
sudo cp ~/homestream/custom-engine/riptide.service /etc/systemd/system/riptide.service
sudo systemctl daemon-reload
sudo systemctl enable --now riptide

# check it
systemctl status riptide --no-pager
curl http://127.0.0.1:3031/     # engine: Riptide, backend: qb

# logs
journalctl -u riptide -f
```

After a `git pull`, restart it to pick up code changes:

```bash
sudo systemctl restart riptide
```

Riptide reads its config on startup, so restart after editing `riptide-config.json` or `.data/qbittorrent.json` too.

Config: `custom-engine/riptide-config.json`

## Why it's better than rqbit here

| # | Feature | What it does |
|---|---|---|
| 2 | **Real seeder gate** | UDP-scrapes trackers before adding; dead swarms (0 seeders) are rejected with HTTP 409, so HomeStream moves to its next ranked source instead of stalling at 0 bytes |
| 3 | **15 s failover** | If a registered torrent has 0 peers and 0 bytes after 15 s, Riptide deletes it and switches to the alternate infoHash (`?alt=` on add) |
| 4 | **Stream-first focus** | Remembers the file HomeStream will play (`update_only_files`) and keeps that file's pieces hot; qB backend sets real file priorities |
| 5 | **Bounded state + rolling cleanup** | Liveness maps capped at 500 entries; torrents idle for 30 min are deleted automatically |

Watchdog compatibility: empty-body `POST /torrents` answers HTTP 400 instantly (Riptide never wedges like rqbit did).

## rqbit API surface implemented

| Endpoint | Response shape |
|---|---|
| `GET /torrents` | `{ torrents: [{ id, info_hash, name, total_pieces }] }` |
| `POST /torrents?overwrite=true` | Magnet (text/plain) or `.torrent` bytes → `{ id, details: { id, info_hash } }`; empty body → 400 instantly |
| `GET /torrents/{id}` | `{ files: [{ name, length }], output_folder }` |
| `GET /torrents/{id}/stats` | `{ snapshot: { fetched_bytes, downloaded_and_checked_bytes, peer_stats: { live, live_seeders } }, download_speed: { human_readable } }` |
| `POST /torrents/{id}/update_only_files` | JSON `{ only_files: [idx] }` → 200 |
| `GET /torrents/{id}/stream/{fileIdx}` | 206 + `Content-Length`, `Content-Range`, video content-type |
| `POST /torrents/{id}/delete` / `/{infoHash}/delete` | 200 |
| `POST /torrents/{id}/pause` | 200 |
| `GET /` | `{ ok, engine: "Riptide", backend, features }` |

## Backends

- **mock** — serves a local file with simulated stats; zero setup for development.
- **qb** — proxies to qBittorrent WebUI (real downloads today). Replace `BE` with your own peer/piece engine later; HomeStream never changes.

## Verified

```
add → 200 | stats → 200 | only_files → 200 | stream Range → 206
HomeStream rqEnsureTorrent → Riptide stream URL ✅
seeder gate (0 seeders) → 409 "dead_swarm" ✅
watchdog canary (empty POST) → 400 ✅
```
