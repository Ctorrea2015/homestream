#!/usr/bin/env bash
# Build hs-swarm-shim INSIDE TorrentPlayer's workspace so its vendored
# [patch.crates-io] (librqbit-dht, librqbit-tracker-comms) apply exactly as
# upstream intends. Standalone Cargo path deps do not inherit those patches.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
TP="$ROOT/../tp-src"
if [ ! -f "$TP/Cargo.toml" ] || [ ! -d "$TP/vendor/librqbit-dht" ]; then
  echo "Clone TorrentPlayer first:" >&2
  echo "  cd $(dirname "$ROOT") && git clone https://github.com/torrentplayer/torrentplayer.git tp-src" >&2
  echo "  (cd tp-src && git fetch --tags && git checkout v0.3.3)" >&2
  exit 1
fi

# v0.3.3's Cargo.lock pins librqbit* 9.0.1 and its vendored DHT patch.
(cd "$TP" && git fetch --tags && git checkout -- Cargo.lock && git checkout v0.3.3)

mkdir -p "$TP/crates/hs-swarm-shim/src"
cp "$ROOT/src/main.rs" "$TP/crates/hs-swarm-shim/src/main.rs"
cat > "$TP/crates/hs-swarm-shim/Cargo.toml" <<'EOF'
[package]
name = "hs-swarm-shim"
version = "0.1.0"
edition.workspace = true
license = "MIT OR Apache-2.0"
description = "Headless TorrentPlayer swarm backend behind HomeStream Riptide's API"

[dependencies]
bytes.workspace = true
http-body-util.workspace = true
hyper = { workspace = true, features = ["server", "http1"] }
hyper-util = { workspace = true, features = ["tokio"] }
serde_json.workspace = true
tokio.workspace = true
# Force exact 9.0.1 so Cargo cannot drift to crates.io 9.1.0 (which lacks
# DhtTransport) and must use TorrentPlayer's vendored [patch.crates-io] crates.
librqbit = { version = "=9.0.1", default-features = false, features = ["rust-tls"] }
librqbit-core = { version = "=9.0.1", default-features = false, features = ["sha1-ring"] }
librqbit-dht = "=9.0.1"
librqbit-tracker-comms = "=9.0.1"
librqbit-upnp = "=9.0.1"
torrentplayer-torrent.workspace = true
torrentplayer-prioritize.workspace = true
torrentplayer-stream.workspace = true
EOF

cd "$TP"
echo "TorrentPlayer commit: $(git rev-parse --short HEAD)"
cargo build --release -p hs-swarm-shim
echo "Built: $TP/target/release/hs-swarm-shim"
