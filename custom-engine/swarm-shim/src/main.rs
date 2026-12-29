// SPDX-License-Identifier: MIT OR Apache-2.0
//! Headless HTTP bridge from TorrentPlayer's streaming-first Rust swarm engine
//! to HomeStream Riptide's librqbit-compatible API.
//!
//! Based on TorrentPlayer (https://github.com/torrentplayer/torrentplayer,
//! Copyright TorrentPlayer Contributors, MIT OR Apache-2.0).
//!
//! Endpoints (all on 127.0.0.1:3032 by default):
//!   GET  /                              health
//!   POST /torrents                      add magnet / .torrent bytes (empty body = 400 canary)
//!   GET  /torrents                      list
//!   GET  /torrents/{id}                 detail (files)
//!   GET  /torrents/{id}/stats           rqbit-shaped stats
//!   GET  /torrents/{id}/stream/{file}   302 to StreamServer + seek-driven playhead update
//!   POST /torrents/{id}/delete|pause|start

use std::{collections::HashMap, net::SocketAddr, path::PathBuf, sync::Arc};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::Mutex};
use torrentplayer_torrent::{
    EngineChoice, Playback, StreamEngine, StreamEngineConfig, TorrentId, TorrentSource,
};
use torrentplayer_stream::{ServerConfig, StreamServer};

/// Assumed media bitrate (bytes/s) to translate HTTP Range offsets into the
/// `position_secs`/`duration_secs` pair that TorrentPlayer's Playback expects.
/// With duration = len / rate and position = start / rate, the engine computes
/// playhead = start exactly, so every player seek reprioritizes immediately.
const ASSUMED_RATE: f64 = 1_500_000.0;

struct State {
    engine: StreamEngine,
    stream_server: StreamServer,
    playbacks: Mutex<HashMap<TorrentId, Playback>>,
    data_dir: PathBuf,
}

type Resp = Response<Full<Bytes>>;

fn json_resp(code: StatusCode, v: Value) -> Resp {
    Response::builder()
        .status(code)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(v.to_string())))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::from(b"{}".to_vec()))))
}

fn redirect(url: String) -> Resp {
    Response::builder()
        .status(StatusCode::FOUND)
        .header(header::LOCATION, url)
        .body(Full::new(Bytes::new()))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

fn err_resp(msg: String) -> Resp {
    json_resp(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error_kind": "internal_error", "human_readable": msg }))
}

fn resolve_id(st: &State, key: &str) -> Option<TorrentId> {
    if key.len() == 40 && key.chars().all(|c| c.is_ascii_hexdigit()) {
        st.engine.torrent_with_hash(key)
    } else {
        key.parse::<TorrentId>().ok().filter(|id| st.engine.contains(*id))
    }
}

/// StreamEngine::remove forgets the torrent but leaves its files on disk —
/// remove the files/cache for this info hash so playback cache doesn't pile up.
fn remove_torrent_files(data_dir: &std::path::Path, hash: &str, info: Option<&torrentplayer_torrent::TorrentInfo>) {
    let lower = hash.to_lowercase();
    for base in [data_dir.join("torrentplayer-swarm"), data_dir.join("librqbit"), data_dir.to_path_buf()] {
        if let Ok(entries) = std::fs::read_dir(&base) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if name.contains(&lower) {
                    let _ = if entry.path().is_dir() {
                        std::fs::remove_dir_all(entry.path())
                    } else {
                        std::fs::remove_file(entry.path())
                    };
                }
            }
        }
        if let Some(info) = info {
            for f in &info.files {
                if f.path.contains("..") { continue; }
                let p = base.join(&f.path);
                if p.starts_with(&base) {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }
}

fn range_start(headers: &hyper::HeaderMap) -> u64 {
    let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) else {
        return 0;
    };
    range
        .strip_prefix("bytes=")
        .and_then(|r| r.split('-').next())
        .and_then(|n| n.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

async fn handle(st: Arc<State>, req: Request<Incoming>) -> Result<Resp, hyper::Error> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let headers = req.headers().clone();
    let body = req.collect().await.map(|c| c.to_bytes()).unwrap_or_default();

    if method == Method::GET && path == "/" {
        return Ok(json_resp(StatusCode::OK, json!({
            "ok": true, "engine": "TorrentPlayerSwarm", "backend": "swarm", "compat": "rqbit",
        })));
    }

    if method == Method::POST && path == "/torrents" {
        // Empty-body canary contract — lib/rqbitWatchdog.js probes POST /torrents
        // with no body and expects an immediate HTTP 400.
        if body.is_empty() || body.iter().all(|b| b.is_ascii_whitespace()) {
            return Ok(json_resp(StatusCode::BAD_REQUEST, json!({
                "error_kind": "internal_error", "human_readable": "error adding torrent: error decoding",
            })));
        }
        let text = String::from_utf8_lossy(&body);
        let source = if body.first() == Some(&b'd') || text.starts_with("d8:announce")
            || text.starts_with("d13:announce-list")
        {
            TorrentSource::from_file_bytes(body)
        } else {
            TorrentSource::parse_link(text.trim())
        };
        return Ok(match source {
            Ok(src) => match st.engine.add(src).await {
                Ok(info) => json_resp(StatusCode::OK, json!({
                    "id": info.id,
                    "info_hash": info.info_hash,
                    "details": { "id": info.id, "info_hash": info.info_hash },
                })),
                Err(e) => err_resp(format!("swarm add failed: {e}")),
            },
            Err(e) => json_resp(StatusCode::BAD_REQUEST, json!({
                "error_kind": "internal_error", "human_readable": format!("bad source: {e}"),
            })),
        });
    }

    if method == Method::GET && path == "/torrents" {
        let list: Vec<Value> = st.engine.torrent_ids().into_iter().filter_map(|id| {
            st.engine.info(id).ok().map(|i| json!({
                "id": i.id,
                "info_hash": i.info_hash,
                "name": i.name,
                "total_bytes": i.total_len,
                "total_pieces": i.total_len / i.piece_len.max(1) as u64,
            }))
        }).collect();
        return Ok(json_resp(StatusCode::OK, json!({ "torrents": list })));
    }

    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if parts.len() >= 2 && parts[0] == "torrents" {
        let Some(id) = resolve_id(&st, parts[1]) else {
            return Ok(json_resp(StatusCode::NOT_FOUND, json!({
                "error_kind": "no such torrent", "human_readable": "no such torrent",
            })));
        };
        let op = parts.get(2).copied().unwrap_or("");

        if method == Method::GET && op.is_empty() {
            return Ok(match st.engine.info(id) {
                Ok(info) => json_resp(StatusCode::OK, json!({
                    "output_folder": st.data_dir,
                    "files": info.files.iter().map(|f| json!({
                        "name": f.path, "length": f.len, "index": f.index,
                    })).collect::<Vec<_>>(),
                })),
                Err(e) => err_resp(format!("{e}")),
            });
        }

        if method == Method::GET && op == "stats" {
            return Ok(match st.engine.stats(id).await {
                Ok(s) => {
                    let info = st.engine.info(id).ok();
                    let total = info.as_ref().map(|i| i.total_len).unwrap_or(s.progress_bytes);
                    let got = s.progress_bytes;
                    let speed = format!("{:.2} MiB/s", s.download_bps as f64 / 1_048_576.0);
                    let eta = if s.download_bps > 0 && total > got {
                        format!("{}s", (total - got) / s.download_bps)
                    } else { "0s".into() };
                    json_resp(StatusCode::OK, json!({
                        "total_bytes": total,
                        "finished": total > 0 && got >= (total as f64 * 0.98) as u64,
                        "snapshot": {
                            "total_bytes": total,
                            "fetched_bytes": got,
                            "downloaded_and_checked_bytes": got,
                            "peer_stats": { "live": s.peers_live, "live_seeders": 0, "seen": s.peers_seen },
                        },
                        "download_speed": { "human_readable": speed },
                        "time_remaining": { "human_readable": eta },
                    }))
                }
                Err(e) => err_resp(format!("{e}")),
            });
        }

        if method == Method::GET && op == "stream" {
            let Some(file) = parts.get(3).and_then(|s| s.parse::<usize>().ok()) else {
                return Ok(json_resp(StatusCode::BAD_REQUEST, json!({ "error": "bad file index" })));
            };
            let mut playbacks = st.playbacks.lock().await;
            if !playbacks.contains_key(&id) {
                match st.engine.start_playback(id, file, torrentplayer_prioritize::Config::default()).await {
                    Ok(p) => { playbacks.insert(id, p); }
                    Err(e) => return Ok(err_resp(format!("start_playback: {e}"))),
                }
            }
            // Every player seek opens a new Range request here — update the
            // deadline scheduler's playhead before handing off to StreamServer.
            if let Some(p) = playbacks.get(&id) {
                if let Ok(info) = st.engine.info(id) {
                    if let Some(entry) = info.files.iter().find(|f| f.index == file) {
                        let start = range_start(&headers).min(entry.len) as f64;
                        let duration = entry.len as f64 / ASSUMED_RATE;
                        p.update(start / ASSUMED_RATE, Some(duration));
                    }
                }
            }
            drop(playbacks);
            return Ok(match st.engine.media_source(id, file).await {
                Ok(source) => match st.stream_server.publish_private(source) {
                    Ok(published) => redirect(published.url),
                    Err(e) => err_resp(format!("publish: {e}")),
                },
                Err(e) => err_resp(format!("media_source: {e}")),
            });
        }

        if method == Method::POST && op == "delete" {
            st.playbacks.lock().await.remove(&id);
            let info = st.engine.info(id).ok();
            return Ok(match st.engine.remove(id).await {
                Ok(()) => {
                    remove_torrent_files(&st.data_dir, &parts[1], info.as_ref());
                    json_resp(StatusCode::OK, json!({}))
                }
                Err(e) => err_resp(format!("{e}")),
            });
        }
        if method == Method::POST && (op == "pause" || op == "start") {
            return Ok(match st.engine.set_paused(id, op == "pause").await {
                Ok(()) => json_resp(StatusCode::OK, json!({})),
                Err(e) => err_resp(format!("{e}")),
            });
        }
    }

    Ok(json_resp(StatusCode::NOT_FOUND, json!({ "error": "not found" })))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("SWARM_SHIM_PORT")
        .ok().and_then(|v| v.parse().ok()).unwrap_or(3032);
    let data_dir = PathBuf::from(
        std::env::var("SWARM_SHIM_DATA")
            .unwrap_or_else(|_| "/home/ctorres19956/.local/share/hs-swarm".to_string()),
    );
    std::fs::create_dir_all(&data_dir)?;

    let mut cfg = StreamEngineConfig::new(data_dir.clone());
    cfg.choice = EngineChoice::Swarm;
    cfg.public_discovery = true;
    cfg.dht_state_dir = Some(data_dir.join("dht"));
    let engine = StreamEngine::start(cfg).await?;
    let stream_server = StreamServer::start(ServerConfig::default()).await?;
    let state = Arc::new(State { engine, stream_server, playbacks: Mutex::new(HashMap::new()), data_dir });

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = TcpListener::bind(addr).await?;
    println!("hs-swarm-shim (TorrentPlayer swarm) on http://{addr}");
    loop {
        let (stream, _) = listener.accept().await?;
        let st = state.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, hyper::service::service_fn(move |req| handle(st.clone(), req)))
                .await;
        });
    }
}
