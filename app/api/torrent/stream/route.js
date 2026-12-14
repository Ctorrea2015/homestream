import { NextResponse } from "next/server";
import { getTorrent, pickVideoFile, prioritizePieces } from "@/lib/torrent";
import { qbEnsureTorrent, qbReadRange, qbAvailable } from "@/lib/qbittorrent";
import { rqEnsureTorrent, rqWaitForData } from "@/lib/rqbit";
import path from "node:path";
import fs from "node:fs/promises";
import { touchStream, openStream, closeStream } from "@/lib/idleTorrents";
import { getEpisode, clearStream, ledgerKey } from "@/lib/streamLedger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Space floor: refuse new torrents when free space is below this.
 *  Writing to a 100%-full SD card is how the fs bitmap got corrupted (2026-11-13). */
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

/**
 * Prove an engine's stream actually yields bytes before handing it to a
 * player. rqbit can report "checked" pieces yet serve headers with an empty
 * body — that is the black screen. A 1-byte Range probe with a hard timeout
 * catches it and lets the chain fall through to qB.
 */
async function hasFirstBytes(url, ms = 6000, range = "bytes=0-0") {
  let reader = null;
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": "HomeStream/1.0 VLC/3.0", Range: range },
      signal: AbortSignal.timeout(ms),
    });
    if (!r.ok && r.status !== 206) return false;
    reader = r.body?.getReader();
    if (!reader) return false;
    const first = await reader.read();
    return Boolean(first.value?.length);
  } catch {
    return false;
  } finally {
    try { await reader?.cancel(); } catch {}
  }
}

async function freeSpaceBytes() {
  try {
    const st = await fs.statfs(process.cwd());
    return st.bavail * st.bsize;
  } catch {
    return Infinity; // don't block playback if statfs is unavailable
  }
}

/**
 * Wrap a response body so the janitor can see a LIVE connection. A player
 * (Debrify especially) opens ONE long-lived Range connection for a whole
 * movie — zero new HTTP requests while it reads — so request-counting alone
 * let the janitor delete an actively-watched stream (Between the Lions,
 * 2026-11-17). This wrapper: registers the connection at open, refreshes the
 * liveness lease on EVERY chunk that flows, and deregisters on close/cancel.
 */
function trackStream(source, infoHash) {
  const web = source instanceof ReadableStream ? source : ReadableStream.from(source);
  return web.pipeThrough(
    new TransformStream({
      start() { openStream(infoHash); },
      transform(chunk, controller) {
        touchStream(infoHash); // every flowing chunk = still watching
        controller.enqueue(chunk);
      },
      cancel() { closeStream(infoHash); },
      flush() { closeStream(infoHash); },
    })
  );
}

const MIME = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime",
  ".mkv": "video/x-matroska", ".webm": "video/webm", ".avi": "video/x-msvideo",
  ".ts": "video/mp2t", ".flv": "video/x-flv", ".mpg": "video/mpeg", ".wmv": "video/x-ms-wmv",
};

/** Serve a byte range out of a qB-downloaded file (shared by the fallback
 *  the qB engine). */
async function serveFromQb(q, rangeHeader) {
  touchStream(q.qbHash || "");
  const ext = path.extname(q.name).toLowerCase();
  const headers = {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  const m = rangeHeader && /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  let start = m && m[1] ? parseInt(m[1], 10) : 0;
  let end = (m && m[2] ? parseInt(m[2], 10) : Math.max(q.size - 1, 0));
  if (isNaN(start) || start > end) start = 0;
  end = Math.min(end, q.size - 1);
  headers["Content-Range"] = `bytes ${start}-${end}/${q.size}`;
  headers["Content-Length"] = String(end - start + 1);

  // Wait for REAL bytes at the requested range. qB's sequential download
  // fills the file front-to-back, but a mid-file range can still be a sparse
  // hole — serving zeros made mpv stall and reconnect repeatedly (Anastasia
  // at 81%). Hold the response until those pieces land (up to ~30s); the
  // player shows a spinner instead of getting a dead stream.
  try {
    const fh = await fs.open(q.filePath, "r");
    const probe = Buffer.alloc(2048);
    for (let i = 0; i < 30; i++) {
      const { bytesRead } = await fh.read(probe, 0, probe.length, start);
      if (bytesRead > 0 && probe.subarray(0, bytesRead).some((b) => b !== 0)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    await fh.close();
  } catch {}

  const node = qbReadRange(q.filePath, start, end);
  return new Response(trackStream(node, q.qbHash || ""), { status: 206, headers });
}

/** GET /api/torrent/stream?infoHash=<40-hex> — proxies a BitTorrent file as
 * chunkable HTTP video (206 Range requests), exactly like Stremio's local
 * stream server. First play needs swarm peers, so it can take a while to
 * reach playable speed; browsers just see a normal byte stream.
 *
 * Engine order: Riptide (custom, self-healed by Doctor), then stock rqbit →
 * qBittorrent → webtorrent as fallbacks.
 */

/** Negative cache: a hash whose rqbit engine failed twice in a row is skipped
 * for 90s, so a player's 5-10s retry storm can't hammer a wedged daemon while
 * the watchdog prepares a restart. ONE failure never skips rqbit — a transient
 * timeout must not hand playback to qB, which is now only the fallback.
 * Riptide is exempt — it's always tried first (Doctor self-heals it). */
function rqFail(name = "rqbit") {
  const g = globalThis;
  if (!g.__hsRqFail) g.__hsRqFail = new Map();
  if (!g.__hsRqFail.has(name)) g.__hsRqFail.set(name, new Map());
  return g.__hsRqFail.get(name);
}
const RQ_FAIL_TTL = 90 * 1000;

/** Engine decision: try each engine in order, returning the first successful Response. */
export async function GET(request) {
  const sp = new URL(request.url).searchParams;
  const infoHash = ((sp.get("infoHash")) || "").toLowerCase();
  const nameHint = sp.get("name") + " " + (sp.get("ep") || "").toUpperCase(); // "S01E02" helps pick the right file in season packs
  const trackers = sp.getAll("tr"); // addon-injected trackers (Stremio's trick) — declared before the engines below reference it (an earlier TDZ ReferenceError silently killed the qB branch)
  const rangeHeader = request.headers.get("range");
  if (!/^[a-f0-9]{40}$/.test(infoHash)) {
    return NextResponse.json({ error: "Provide a valid 40-char infoHash" }, { status: 400 });
  }
  // ?engine=<rqbit|qb|webtorrent> — force ONE engine (diagnostic override).
  // Without it the chain runs in order. With it, only that engine is tried and
  // a failure returns 504 instead of falling through, so a test proves which
  // engine actually delivers bytes on a given source (2026-11-18: webtorrent
  // is Engine 3 but had never been reached in isolation).
  const engine = (sp.get("engine") || "").toLowerCase();
  if (engine && !["rqbit", "riptide", "qb", "webtorrent"].includes(engine)) {
    return NextResponse.json({ error: `Unknown engine — use rqbit, riptide, qb, or webtorrent` }, { status: 400 });
  }
  if (engine) console.log(`[stream] engine override: ${engine} forced for ${infoHash.slice(0, 10)}…`);

  // Space-floor guardrail: never start a torrent write when the disk is
  // nearly full. Fails fast with a visible message instead of filling the
  // card to zero and breaking the filesystem.
  const free = await freeSpaceBytes();
  if (free < MIN_FREE_BYTES) {
    console.error(`[stream] SPACE FLOOR: ${(free / 1e9).toFixed(1)} GB free < 5 GB — refusing torrent ${infoHash.slice(0, 10)}…`);
    return NextResponse.json(
      { error: `Server disk almost full (${(free / 1e9).toFixed(1)} GB free). Torrents are deleted when you close a player — close open players and try again.` },
      { status: 507 },
    );
  }

  // ---- Verified-stream shortcut: if the resolver already confirmed real
  // bytes on a specific engine, connect DIRECTLY to that engine's stream URL.
  // This avoids re-registering the magnet (which causes the 404/slow-file race)
  // and guarantees the player gets the engine the resolver verified.
  if (!engine) {
    const verified = getEpisode(infoHash, nameHint);
    if (verified?.streamUrl) {
      try {
        // qB creates the sparse file a few seconds after registration — the
        // ledger can be recorded just before that file exists. Retry the 404
        // for up to 15s instead of giving up on the first miss (which forced
        // the whole engine chain to re-register and waste another 15s).
        let upstream = null;
        for (let attempt = 0; attempt < 15; attempt++) {
          // qbEnsureTorrent now waits for REAL head bytes (up to 120s) instead
          // of serving sparse zeros. An 8s header timeout aborted that wait,
          // cleared the ledger, and bounced every play through empty rqbit →
          // qB → VLC reconnect → repeat. Give the verified engine time.
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 150000);
          try {
            upstream = await fetch(verified.streamUrl, {
              headers: { "User-Agent": "HomeStream/1.0 VLC/3.0", ...(rangeHeader ? { Range: rangeHeader } : {}) },
              redirect: "follow",
              signal: ctl.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          if (upstream.ok || upstream.status === 206 || upstream.status !== 404) break;
          try { await upstream.body?.cancel(); } catch {}
          if (attempt === 0) console.log(`[stream] verified ledger: stream 404, waiting for file…`);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        // A stale Range (player reconnected after a seek/engine switch) is
        // benign — forward the 416 instead of destroying a valid ledger entry.
        if (upstream?.status === 416) {
          const h416 = new Headers();
          const cr = upstream.headers.get("Content-Range");
          if (cr) h416.set("Content-Range", cr);
          h416.set("Accept-Ranges", "bytes");
          return new Response(null, { status: 416, headers: h416 });
        }
        if (upstream.ok || upstream.status === 206) {
          console.log(`[stream] verified ledger hit: ${verified.engine} serving ${infoHash.slice(0, 10)} directly`);
          touchStream(infoHash);
          const ext = path.extname(verified.name || "").toLowerCase();
          const headers = {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
          };
          for (const h of ["Content-Length", "Content-Range"]) {
            const v = upstream.headers.get(h);
            if (v) headers[h] = v;
          }
          return new Response(trackStream(upstream.body, infoHash), { status: upstream.status === 206 ? 206 : 200, headers });
        }
        // Ledger URL failed. KEEP the entry — it names the engine the resolver
        // actually verified; clearing it only sends the next retry through an
        // empty rqbit and back. Bench rqbit briefly so we go straight to qB.
        try { await upstream?.body?.cancel(); } catch {}
        console.log(`[stream] verified ledger miss (${upstream?.status}) — falling back, keeping ledger`);
        if (/qb|riptide/i.test(String(verified.engine))) {
          rqFail().set(infoHash, { at: Date.now(), count: 2, err: "verified qB ledger" });
        }
      } catch (e) {
        console.log(`[stream] verified ledger error (${String(e).slice(0, 60)}) — falling back, keeping ledger`);
        if (/qb|riptide/i.test(String(verified.engine))) {
          rqFail().set(infoHash, { at: Date.now(), count: 2, err: "verified qB ledger" });
        }
      }
    }
  }

  // ---- Primary engine: rqbit. Riptide is intentionally NOT tried here: its
  // stream endpoint reads qB's sparse file mid-download, so players get zeros
  // (black screen) even when stats report bytes. Riptide remains the RESOLVER's
  // primary (seeder gate + byte verification) — just not the byte server.
  const engines = [];
  if (!engine || engine === "rqbit") engines.push({ name: "rqbit", host: null, forced: engine === "rqbit" });
  for (const eng of engines) {
    const fails = rqFail(eng.name);
    const failEntry = fails.get(infoHash);
    const cooling = failEntry && failEntry.count >= 2 && Date.now() - failEntry.at < RQ_FAIL_TTL;
    // Riptide is NEVER skipped: it's the user's custom primary engine and the
    // Doctor self-heals it every 5 min, so benching it only hands plays to qB.
    // Stock rqbit keeps the cooldown as a safety net for a wedged daemon.
    if (cooling && !eng.forced && eng.name !== "Riptide") {
      console.log(`[stream] ${eng.name} cooling down after ${failEntry.count} failures — trying next engine`);
      continue;
    }
    try {
      const r = await rqEnsureTorrent({ infoHash, nameHint, trackers, host: eng.host });
      if (r) {
        console.log(`[stream] ${eng.name} engine serving ${r.name} (${Math.round(r.size / 1048576)} MB)`);
        touchStream(infoHash);
        const rid = r.streamUrl.split("/torrents/")[1]?.split("/")[0];
        // Short warm-up only. The resolver already verifies first bytes before
        // returning this URL, so a long 60s hold here is redundant — and with
        // hash-based stream URLs the stats poll can fail, making every play
        // stall ~50s. 3s is a fast safety net — the poll checks VERIFIED
        // checked bytes every 250ms, so it returns as soon as the first real
        // piece lands instead of waiting a fixed second per poll.
        const warmed = await rqWaitForData(rid, infoHash, 3000, eng.host);
        if (!warmed) {
          console.error(`[stream] ${eng.name}: no first bytes after 3s — failing over (black-screen guard)`);
          throw new Error(`${eng.name}: no first bytes after 3s`);
        }
        // qB creates the sparse file 5-10s AFTER the torrent is registered.
        // Riptide's stream endpoint 404s until that file exists — 4s of retry
        // was too short (every play still fell to rqbit). Retry up to 15s,
        // re-resolving the torrent each time so the file index/path is fresh.
        let upstream = null;
        for (let attempt = 0; attempt < 15; attempt++) {
          // Timeout ONLY until headers arrive — clear the timer afterward so
          // the long-lived body isn't cut off mid-movie.
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 8000);
          try {
            upstream = await fetch(r.streamUrl, {
              headers: { "User-Agent": "HomeStream/1.0 VLC/3.0", ...(rangeHeader ? { Range: rangeHeader } : {}) },
              redirect: "follow",
              signal: ctl.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          if (upstream.ok || upstream.status === 206 || upstream.status !== 404) break;
          if (attempt === 0) console.log(`[stream] ${eng.name}: stream 404 (file not created yet) — retrying`);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        // Head-of-stream proof: a wedge that returns 200 with no body would
        // otherwise sit on a black screen forever. Fail over to qB instead.
        if (!(await hasFirstBytes(r.streamUrl, 6000, rangeHeader || "bytes=0-0"))) {
          console.error(`[stream] ${eng.name}: stream produced no bytes — failing over to qB`);
          throw new Error(`${eng.name}: stream produced no bytes`);
        }
        // A 416 means the player asked for a range past THIS source's end (it
        // cached headers from a different, larger source). Forward the 416 with
        // the engine's Content-Range so the player re-requests a valid range —
        // throwing here killed playback instead of letting the player recover.
        if (upstream?.status === 416) {
          console.log(`[stream] ${eng.name}: HTTP 416 (stale range) — forwarding to player`);
          const h416 = new Headers();
          const cr = upstream.headers.get("Content-Range");
          if (cr) h416.set("Content-Range", cr);
          h416.set("Accept-Ranges", "bytes");
          return new Response(null, { status: 416, headers: h416 });
        }
        if (!upstream.ok && upstream.status !== 206) {
          try { await upstream.body?.cancel(); } catch {}
          throw new Error(`${eng.name} stream endpoint returned HTTP ${upstream.status}`);
        }
        const ext = path.extname(r.name).toLowerCase();
        const headers = {
          "Content-Type": MIME[ext] || "application/octet-stream",
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        };
        for (const h of ["Content-Length", "Content-Range"]) {
          const v = upstream.headers.get(h);
          if (v) headers[h] = v;
        }
        fails.delete(infoHash); // engine worked — clear its cooldown
        return new Response(trackStream(upstream.body, infoHash), { status: upstream.status === 206 ? 206 : 200, headers });
      }
    } catch (e) {
      const prev = fails.get(infoHash);
      fails.set(infoHash, { at: Date.now(), count: (prev?.count || 0) + 1, err: String(e?.message || e).slice(0, 80) });
      const stack = String(e?.stack || "").split("\n").slice(0, 3).join(" | ");
      console.error(`[stream] ${eng.name} engine failed (${String(e).slice(0, 120)}) at ${stack} — ${eng.forced ? "forced override, stopping" : "trying next engine"}`);
    }
    if (eng.forced) {
      return NextResponse.json({ error: `${eng.name} engine failed (forced ?engine=${engine})` }, { status: 504 });
    }
  }

  // ---- qBittorrent (fallback — sequential, serves from disk) -----
  // qB is the fallback: sequential download + first/last piece priority, then
  // plain disk reads. qbEnsureTorrent short-circuits when qB already holds a
  // torrent with REAL data (progress>0 guard), so repeat plays stay fast.
  // (?engine= override: skipped unless qb is the forced engine.)
  if (!engine || engine === "qb") {
    try {
      const q = await qbEnsureTorrent({ infoHash, nameHint, trackers });
      if (q) {
        console.log(`[stream] qBittorrent engine serving ${q.name} (${Math.round(q.size / 1048576)} MB)`);
        return await serveFromQb(q, rangeHeader);
      }
    } catch (e) {
      console.error(`[stream] qBittorrent engine failed (${String(e).slice(0, 120)}) — ${engine === "qb" ? "forced override, stopping" : "trying webtorrent"}`);
    }
    if (engine === "qb") {
      return NextResponse.json({ error: "qBittorrent engine failed (forced ?engine=qb)" }, { status: 504 });
    }
  }

  // A forced engine that wasn't served above must NOT fall through to
  // webtorrent — that makes diagnostics prove nothing.
  if (engine === "riptide") {
    return NextResponse.json({ error: "Riptide is not configured (forced ?engine=riptide)" }, { status: 504 });
  }

  // ---- webtorrent (last resort) ---------------------------------------------------
  // Reached when nothing was forced, or when webtorrent IS the forced engine.
  if (!(await qbAvailable())) console.log("[stream] qbittorrent not configured — using webtorrent engine");
  let t, pick;
  try {
    t = await getTorrent(infoHash);
    pick = pickVideoFile(t, nameHint);
  } catch (err) {
    return NextResponse.json({ error: err?.message || "Torrent failed" }, { status: 504 });
  }
  if (!pick) {
    return NextResponse.json({ error: "No playable video file inside this torrent" }, { status: 400 });
  }

  t._hsTouch = Date.now();
  touchStream(infoHash); // ledger: a client is reading this torrent
  const file = pick.file;
  prioritizePieces(t, file); // aim the swarm at this file's pieces
  // External players (VLC/Infuse) give up fast when connected to a stream
  // that sends headers but no data. If nothing has downloaded yet, hold the
  // response until the first piece arrives so the player's connect timeout
  // starts counting against real bytes, not silence.
  if (!t.downloaded && !t.received) {
    await new Promise((resolve) => {
      const started = Date.now();
      const check = setInterval(() => {
        if (t.downloaded > 0 || t.received > 0 || Date.now() - started > 90_000) {
          clearInterval(check);
          resolve();
        }
      }, 500);
      t.once?.("ready", () => { clearInterval(check); resolve(); });
    });
  }
  const ext = pick.ext;
  const headers = {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };

  if (!rangeHeader) {
    headers["Content-Length"] = String(file.length);
    return new Response(trackStream(file.stream(), infoHash), { status: 200, headers });
  }

  const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  let start = m && m[1] ? parseInt(m[1], 10) : 0;
  // Open-ended requests must stream all the way to EOF. Capping them (the old
  // 4MB cap) made transcoders like ffmpeg hit EOF and abort mid-convert, and
  // stalled every HLS session after 3 segments.
  let end = m && m[2] ? parseInt(m[2], 10) : file.length - 1;
  if (isNaN(start) || start > end || end >= file.length) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.length}` } });
  }
  headers["Content-Range"] = `bytes ${start}-${end}/${file.length}`;
  headers["Content-Length"] = String(end - start + 1);

  const node = file.createReadStream({ start, end });
  return new Response(trackStream(node, infoHash), { status: 206, headers });
}