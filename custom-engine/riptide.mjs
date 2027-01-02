/**
 * RIPTIDE — HomeStream's custom streaming torrent engine.
 *
 * Speaks rqbit's exact HTTP API so HomeStream works unchanged
 * (.data/rqbit.json → { "host": "http://127.0.0.1:3031" }).
 *
 * Better than rqbit: real seeder gate (#2), 15s dead-swarm failover (#3),
 * stream-first file focus (#4), bounded state + rolling idle cleanup (#5).
 *
 * Backends:
 *   "mock" — serves a local file with simulated stats (zero setup, for dev)
 *   "qb"   — proxies to qBittorrent's WebUI API (real downloads today; swap
 *            in your own peer/piece logic later without touching HomeStream)
 *
 * Run: node custom-engine/riptide.mjs
 */
import http from "node:http";
import dgram from "node:dgram";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { classifyRead, computePlan, MIB } from "./priorityPlan.js";
import { realBytesStream, openUpstream, pipeUpstream } from "./streamBytes.js";

const CFG_PATH = new URL("./riptide-config.json", import.meta.url);
const DEFAULT = { port: 3031, backend: "mock", qbUrl: "http://127.0.0.1:8080",
  qbUser: "admin", qbPass: "adminadmin",
  // Better-than-rqbit knobs
  seederGate: true, minSeeders: 3, failoverMs: 15000, stallMs: 60000, idleMs: 30 * 60 * 1000,
  mockSeeders: 6,
  scrapers: [
    { host: "tracker.opentrackr.org", port: 1337 },
    { host: "open.stealth.si", port: 80 },
    { host: "exodus.desync.com", port: 6969 },
    { host: "tracker.tiny-vps.com", port: 6969 },
  ],
  mock: { infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", file: "./custom-engine/sample.mkv" },
};
const CFG = {
  ...DEFAULT,
  // Reuse HomeStream's qB credentials (.data/qbittorrent.json) unless the
  // local config explicitly overrides them — no duplicate password entry.
  ...(() => {
    try {
      const q = JSON.parse(readFileSync(new URL("../.data/qbittorrent.json", import.meta.url), "utf8"));
      return q?.host ? { qbUrl: q.host, qbUser: q.user, qbPass: q.pass } : {};
    } catch { return {}; }
  })(),
  ...JSON.parse(await fs.readFile(CFG_PATH, "utf8").catch(() => "{}")),
};

const PORT = Number(CFG.port || 3031);
const SWARM_URL = String(CFG.swarmUrl || "http://127.0.0.1:3032").replace(/\/$/, "");

/** Optional Tier 2 backend: proxies Riptide's librqbit-compatible API to the
 *  headless TorrentPlayer swarm shim (custom-engine/swarm-shim). Keeps qB as
 *  the default and rqbit/WebTorrent fallbacks untouched. */
const sw = {
  async list() {
    const r = await fetch(`${SWARM_URL}/torrents`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`swarm list -> HTTP ${r.status}`);
    const j = await r.json();
    return (j.torrents || []).map((t) => ({
      id: t.id, info_hash: String(t.info_hash || "").toLowerCase(),
      name: t.name, total_pieces: t.total_pieces || 0,
      _hash: t.info_hash, save_path: "",
    }));
  },
  async byKey(key) {
    const all = await sw.list();
    const s = String(key);
    if (/^[a-f0-9]{40}$/i.test(s)) return all.find((x) => x.info_hash === s.toLowerCase()) || null;
    // TorrentPlayer's TorrentId is a stable id, NOT an array index — after
    // deletions all[Number(key)] points at the wrong torrent or undefined,
    // which made /torrents/{id} return 500 and the resolver fall to rqbit.
    const byId = all.find((x) => String(x.id) === s);
    return byId || all[Number(s)] || null;
  },
  async add(hash, { body, ctype }) {
    const isTorrent = /x-bittorrent/i.test(ctype);
    const r = await fetch(`${SWARM_URL}/torrents`, {
      method: "POST",
      headers: { "Content-Type": isTorrent ? "application/x-bittorrent" : "text/plain" },
      body: isTorrent ? body : String(body || ""),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`swarm add -> HTTP ${r.status}`);
    const j = await r.json().catch(() => ({}));
    return { id: j.id, details: { id: j.id, info_hash: j.info_hash || hash } };
  },
  async detail(id) {
    const t = await sw.byKey(id);
    if (!t) throw new Error("no such torrent");
    const r = await fetch(`${SWARM_URL}/torrents/${encodeURIComponent(t.info_hash)}`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`swarm detail -> HTTP ${r.status}`);
    const j = await r.json();
    return { output_folder: j.output_folder || "", files: (j.files || []).map((f) => ({ name: f.name, length: f.length, index: f.index })) };
  },
  async stats(id) {
    const t = await sw.byKey(id);
    if (!t) throw new Error("no such torrent");
    const r = await fetch(`${SWARM_URL}/torrents/${encodeURIComponent(t.info_hash)}/stats`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`swarm stats -> HTTP ${r.status}`);
    return r.json();
  },
  async onlyFiles() { return {}; }, // swarm engine selects files via start_playback
  async delete(idOrHash) {
    const t = await sw.byKey(idOrHash);
    if (!t) return {};
    await fetch(`${SWARM_URL}/torrents/${encodeURIComponent(t.info_hash)}/delete`, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => {});
    return {};
  },
  /** Kick a stalled swarm torrent without deleting its downloaded pieces:
   *  pause → resume re-runs TorrentPlayer's peer discovery / piece scheduler. */
  async revive(id) {
    const t = await sw.byKey(id);
    if (!t) return {};
    const base = `${SWARM_URL}/torrents/${encodeURIComponent(t.info_hash)}`;
    await fetch(`${base}/pause`, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    await fetch(`${base}/start`, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => {});
    return {};
  },
  async pause(id) {
    const t = await sw.byKey(id);
    if (t) await fetch(`${SWARM_URL}/torrents/${encodeURIComponent(t.info_hash)}/pause`, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => {});
    return {};
  },
  async start(id) {
    const t = await sw.byKey(id);
    if (t) await fetch(`${SWARM_URL}/torrents/${encodeURIComponent(t.info_hash)}/start`, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => {});
    return {};
  },
};

/* ------------------- real seeder verification (#2) ---------------------- */
/** UDP scrape a tracker for a 20-byte infoHash. Returns {seeders, leechers}
 *  or null on timeout. Uses the tracker's binary scrape protocol, not DHT. */
function scrapeTracker(host, port, hashBuf) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    const finish = (val) => { clearTimeout(timer); try { sock.close(); } catch {} resolve(val); };
    sock.on("error", () => finish(null)); // ICMP port-unreachable must NOT crash the engine
    const timer = setTimeout(() => finish(null), 1200);
    sock.once("message", (msg) => {
      try {
        if (msg.length < 16) throw new Error("short");
        const action = msg.readUInt32BE(0);
        if (action !== 0) throw new Error("connect action");
        const cid = msg.subarray(8, 16);
        // BEP15 scrape request: connection_id@0 (8B), action@8 (2=scrape),
        // transaction_id@12 (4B), then 20-byte info_hash@16 → 36 bytes total.
        const req = Buffer.alloc(36);
        cid.copy(req, 0);
        req.writeUInt32BE(2, 8);                            // action=2 (scrape)
        req.writeUInt32BE(0x51a5, 12);                      // transaction id
        hashBuf.copy(req, 16);                              // full 20-byte hash
        sock.send(req, port, host);
        sock.once("message", (reply) => {
          clearTimeout(timer);
          try {
            // BEP15 scrape reply: action@0, transaction@4, seeders@8,
            // completed@12, leechers@16.
            if (reply.readUInt32BE(0) !== 2 || reply.length < 20) throw new Error("bad scrape");
            resolve({ seeders: reply.readUInt32BE(8), leechers: reply.readUInt32BE(16) });
          } catch { resolve(null); }
          try { sock.close(); } catch {}
        });
      } catch { clearTimeout(timer); try { sock.close(); } catch {} resolve(null); }
    });
    const connect = Buffer.alloc(16);
    Buffer.from("0000041727101980", "hex").copy(connect, 0); // protocol id
    connect.writeUInt32BE(0, 8);                 // action 0 = connect
    connect.writeUInt32BE(1, 12);                // transaction id
    try { sock.send(connect, port, host); } catch { clearTimeout(timer); resolve(null); }
  });
}

/** Sum real peers (seeders + leechers) across trackers. Mock uses config.
 *  Returns -1 when scrapers are unreachable (UNKNOWN → fail open). A torrent
 *  mid-download often has 0 seeders but live leechers trading pieces — those
 *  swarms are perfectly playable and must NOT be rejected as dead. */
async function verifySeeders(infoHash) {
  if (CFG.backend !== "qb") return Number(CFG.mockSeeders) || 0;
  const buf = Buffer.from(infoHash, "hex");
  if (buf.length !== 20) return 0;
  const results = await Promise.allSettled(CFG.scrapers.map((s) => scrapeTracker(s.host, s.port, buf)));
  const ok = results.filter((r) => r.status === "fulfilled" && r.value);
  if (!ok.length) return -1; // all scrapers failed → UNKNOWN, don't gate on it
  return ok.reduce((n, r) => n + r.value.seeders + r.value.leechers, 0);
}

/* ---------------------------- helpers ---------------------------------- */

const j = (res, code, obj) => {
  if (res.headersSent || res.writableEnded) { try { res.destroy(); } catch {} return; }
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
};

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

/** Extract the infoHash from .torrent bytes (sha1 of the bencoded info dict). */
function infoHashFromTorrent(buf) {
  const marker = Buffer.from("4:info");
  const at = buf.indexOf(marker);
  if (at < 0) return null;
  let i = at + marker.length;
  function scan() {
    const c = buf[i];
    if (c === 0x64) { i++; while (buf[i] !== 0x65 && i < buf.length) scan(); i++; return; }
    if (c === 0x6c) { i++; while (buf[i] !== 0x65 && i < buf.length) scan(); i++; return; }
    if (c >= 0x30 && c <= 0x39) {
      const s = i; while (buf[i] !== 0x3a && i < buf.length) i++;
      const n = parseInt(buf.toString("ascii", s, i), 10); i += 1 + n; return;
    }
    while (buf[i] !== 0x65 && i < buf.length) i++; i++; // integer
  }
  scan();
  return crypto.createHash("sha1").update(buf.subarray(at + marker.length, i)).digest("hex");
}

/* --------------------------- mock backend ------------------------------- */

const mockState = { added: false };
const MOCK_HASH = String(CFG.mock.infoHash || "").toLowerCase();

const mock = {
  async list() {
    return mockState.added ? [{ id: 0, info_hash: MOCK_HASH, name: "Mock Show S01E01", total_pieces: 1 }] : [];
  },
  async add(hash) {
    if (hash !== MOCK_HASH) throw new Error(`mock backend only knows ${MOCK_HASH}`);
    mockState.added = true;
    return { id: 0, details: { id: 0, info_hash: MOCK_HASH } };
  },
  async detail(id) {
    const f = path.resolve(CFG.mock.file);
    return { id: 0, output_folder: path.dirname(f), files: [{ name: path.basename(f), length: (await fs.stat(f).catch(() => ({ size: 0 }))).size }] };
  },
  async stats() {
    return {
      snapshot: { fetched_bytes: 1024, downloaded_and_checked_bytes: 1024,
        peer_stats: { live: 3, live_seeders: 2, seen: 10 } },
      download_speed: { human_readable: "1.00 MiB/s" },
      time_remaining: { human_readable: "0s" },
    };
  },
  async onlyFiles() { return {}; },
  async revive() { return {}; },
  async delete() { mockState.added = false; return {}; },
  async pause() { return {}; },
  async start() { return {}; },
  async streamPath(idx) { return path.resolve(CFG.mock.file); },
};

/* --------------------------- qB backend --------------------------------- */

let sid = null;
async function qb(ep, init = {}) {
  if (!sid) {
    const form = new URLSearchParams({ username: CFG.qbUser, password: CFG.qbPass });
    const r = await fetch(`${CFG.qbUrl}/api/v2/auth/login`, { method: "POST", body: form, signal: AbortSignal.timeout(8000) });
    const cookie = r.headers.get("set-cookie") || "";
    const text = await r.text().catch(() => "");
    // qB 4.x: 200 "Ok." + SID cookie | qB 5.x: 204 + SID cookie |
    // 5.x with "bypass auth for localhost" ON: 204 + NO cookie — but API
    // calls need no cookie at all. Treat all as valid (same as lib/qbittorrent.js).
    if (r.ok && (cookie.includes("SID=") || r.status === 204 || /Ok/.test(text))) {
      sid = /SID=[^;]+/.exec(cookie)?.[0]?.replace(/^SID=/, "") || "";
    } else {
      throw new Error(`qB login failed: HTTP ${r.status}`);
    }
  }
  const cookieHeader = sid ? { Cookie: `SID=${sid}` } : {};
  let r = await fetch(`${CFG.qbUrl}/api/v2${ep}`, { ...init, headers: { ...cookieHeader, ...(init.headers || {}) }, signal: AbortSignal.timeout(12000) });
  if (r.status === 403 && sid) {           // qB session expired — re-login and retry
    sid = null;
    const form = new URLSearchParams({ username: CFG.qbUser, password: CFG.qbPass });
    const lr = await fetch(`${CFG.qbUrl}/api/v2/auth/login`, { method: "POST", body: form, signal: AbortSignal.timeout(8000) });
    const sc = lr.headers.get("set-cookie") || "";
    sid = /SID=[^;]+/.exec(sc)?.[0]?.replace(/^SID=/, "") || "";
    const retryHeaders = sid ? { Cookie: `SID=${sid}` } : {};
    r = await fetch(`${CFG.qbUrl}/api/v2${ep}`, { ...init, headers: { ...retryHeaders, ...(init.headers || {}) }, signal: AbortSignal.timeout(12000) });
  }
  if (!r.ok) throw new Error(`qB ${ep} -> HTTP ${r.status}`);
  const ct = r.headers.get("content-type") || "";
  return /json/.test(ct) ? r.json() : r.text();
}

function qbFind(infoHash) {
  return qb("/torrents/info").then((all) => (Array.isArray(all) ? all : []).find((t) => String(t.hash || "").toLowerCase() === infoHash));
}

/** Ensure logged in and return the current Cookie header object for raw fetches. */
async function qbCookie() {
  if (!sid) await qb("/torrents/info").catch(() => {}); // triggers login
  return sid ? { Cookie: `SID=${sid}` } : {};
}

const qbb = {
  // Resolve a key that may be a numeric id OR an infoHash. Numeric ids shift
  // when any torrent is deleted (2026-11-23 Hunger Games "no such torrent"
  // bug), but the infoHash is stable — so hash-based keys always find the
  // CURRENT torrent object.
  async byKey(key) {
    const all = await qbb.list();
    if (/^[a-f0-9]{40}$/i.test(String(key))) return all.find((x) => x.info_hash === String(key).toLowerCase()) || null;
    return all[Number(key)] || null;
  },
  async list() {
    const all = await qb("/torrents/info");
    return (Array.isArray(all) ? all : []).map((t, id) => ({ id, info_hash: String(t.hash || "").toLowerCase(), name: t.name, total_pieces: 0, _hash: t.hash, save_path: t.save_path || "" }));
  },
  async add(hash, { body, ctype, trackers }) {
    let addBody;
    const cookies = await qbCookie();
    if (/x-bittorrent/i.test(ctype)) {
      // qB accepts .torrent uploads as multipart/form-data
      const fd = "----hs" + Date.now();
      const header = Buffer.from(`--${fd}\r\nContent-Disposition: form-data; name="torrents"; filename="torrent.torrent"\r\nContent-Type: application/x-bittorrent\r\n\r\n`);
      const footer = Buffer.from(`\r\n--${fd}--\r\n`);
      // Streaming flags: qB downloads the playhead + first/last pieces first
      // (MP4 moov / MKV Cues often sit at the tail), instead of rarest-first.
      const opts = Buffer.from(`\r\n--${fd}\r\nContent-Disposition: form-data; name="sequentialDownload"\r\n\r\ntrue\r\n--${fd}\r\nContent-Disposition: form-data; name="firstLastPiecePrio"\r\n\r\ntrue`);
      addBody = Buffer.concat([header, Buffer.from(body), opts, footer]);
      const r = await fetch(`${CFG.qbUrl}/api/v2/torrents/add`, { method: "POST", headers: { ...cookies, "Content-Type": `multipart/form-data; boundary=${fd}` }, body: addBody, signal: AbortSignal.timeout(20000) });
      if (!r.ok && r.status !== 409) throw new Error(`qB add -> HTTP ${r.status}`);
    } else {
      // qB returns 409 "torrent already exists" if it's still in qB from a
      // previous play — that's SUCCESS for us, not a failure. Otherwise the
      // resolver falls back to rqbit (slow, no seeder gate/prefetch).
      const form = new URLSearchParams({ urls: String(body || "") });
      form.set("sequentialDownload", "true");
      form.set("firstLastPiecePrio", "true");
      if (trackers.length) form.set("tr", trackers.join("\n"));
      const r = await fetch(`${CFG.qbUrl}/api/v2/torrents/add`, {
        method: "POST",
        headers: { ...cookies, "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok && r.status !== 409) throw new Error(`qB add -> HTTP ${r.status}`);
    }
    // Wait for qB to REGISTER the hash AND have metadata/files. Returning as
    // soon as the hash appears made Riptide announce "engine serving" before
    // qB created the file -> streamPath 404 -> 15s retry storm.
    for (let i = 0; i < 40; i++) {
      const t = await qbFind(hash).catch(() => null);
      if (t) {
        const files = await qb(`/torrents/files?hash=${encodeURIComponent(hash)}`).catch(() => []);
        const hasFiles = Array.isArray(files) && files.length > 0;
        const hasMeta = String(t.name || "").length > 0 && String(t.name) !== hash;
        if (hasFiles && hasMeta) {
          const idx = (await qbb.list()).findIndex((x) => x.info_hash === hash);
          return { id: idx, details: { id: 0, info_hash: hash } };
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("qB did not prepare torrent metadata/files in time");
  },
  async detail(id) {
    const t = await qbb.byKey(id);
    if (!t) throw new Error("no such torrent");
    const files = await qb(`/torrents/files?hash=${encodeURIComponent(t._hash)}`);
    return { output_folder: t.save_path || "", files: (files || []).map((f) => ({ name: f.name, length: f.size, index: f.index })) };
  },
  async stats(id) {
    const t = await qbb.byKey(id);
    if (!t) throw new Error("no such torrent");
    const raw = await qbFind(t.info_hash);
    const total = Number(raw.total_size || 0);
    const done = Number(raw.downloaded || 0);
    return {
      // total_bytes + finished are required by the resolver's and seeder
      // gate's "finished torrent = 0 peers but ALL data" checks. qB's info
      // gives total_size and progress — derive both here.
      total_bytes: total,
      finished: total > 0 && done >= total * 0.98,
      snapshot: { total_bytes: total, fetched_bytes: done, downloaded_and_checked_bytes: done,
        peer_stats: { live: (raw.num_leechs || 0) + (raw.num_seeds || 0), live_seeders: raw.num_seeds || 0, seen: 0 } },
      download_speed: { human_readable: `${((raw.dlspeed || 0) / 1048576).toFixed(2)} MiB/s` },
      time_remaining: { human_readable: `${raw.eta || 0}s` },
    };
  },
  async onlyFiles(id, indexes) {
    const t = await qbb.byKey(id);
    if (!t) return {};
    // File focus is BEST-EFFORT. qB's real WebUI endpoint is
    // /api/v2/torrents/filePrio (hash, id, priority: 0=skip, 3=maximum),
    // one file per call — lib/qbittorrent.js:139-160 uses the same contract.
    // The old /torrents/setFilePriority call 404'd silently, so file focus
    // was never applied on the Riptide path.
    try {
      const files = await qb(`/torrents/files?hash=${encodeURIComponent(t._hash)}`);
      for (const f of (files || [])) {
        const want = indexes.includes(f.index) ? "3" : "0";
        if (String(f.priority || 0) === want) continue;
        const form = new URLSearchParams({ hash: t._hash, id: String(f.index), priority: want });
        await qb("/torrents/filePrio", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form }).catch(() => {});
      }
    } catch {}
    return {};
  },
  async delete(idOrHash) {
    const t = await qbb.byKey(idOrHash);
    if (!t) return {};
    await qb("/torrents/delete", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ hashes: t._hash, deleteFiles: "true" }) });
    sid = null;
    return {};
  },
  async pause(id) {
    const t = await qbb.byKey(id);
    if (t) await qb("/torrents/pause", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ hashes: t._hash }) });
    return {};
  },
  async start(id) {
    const t = await qbb.byKey(id);
    if (t) await qb("/torrents/resume", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ hashes: t._hash }) });
    return {};
  },
  /** Re-announce a stalled torrent to recover peers without deleting the
   *  already-downloaded data (qB sequential downloads can freeze mid-file). */
  async revive(id) {
    const t = await qbb.byKey(id);
    if (!t?._hash) return {};
    const form = new URLSearchParams({ hashes: t._hash });
    const hdrs = { "Content-Type": "application/x-www-form-urlencoded" };
    await qb("/torrents/reannounce", { method: "POST", headers: hdrs, body: form }).catch(() => {});
    await qb("/torrents/resume", { method: "POST", headers: hdrs, body: form }).catch(() => {});
    return {};
  },
  async streamPath(id, idx) {
    const t = await qbb.byKey(id);
    if (!t) throw new Error("no such torrent");
    // Use t.info_hash (STABLE), not t.id (array index that shifts when any
    // torrent is added/removed) — detail(index) can point at a different
    // torrent or out of range, producing "no such torrent" on playback.
    const files = await this.detail(t.info_hash);
    const f = files.files[idx];
    if (!f) throw new Error("no such file index");
    const base = files.output_folder || "";
    const direct = path.join(base, f.name);
    const wanted = path.basename(f.name).toLowerCase();
    const info = await qbFind(t.info_hash).catch(() => null);
    const content = info?.content_path || "";
    // Prefer the path qB actually reports as content — the first candidate
    // used to be a stale full-size SPARSE file that returned 206 + all zeros
    // (valid HTTP, black screen). Only return a file with real head bytes.
    const candidates = [];
    if (content) candidates.push(content, path.join(content, f.name), path.join(content, path.basename(f.name)));
    candidates.push(direct);
    if (base) {
      const found = await walk(base, 0);
      if (found) candidates.push(found);
    }
    for (let i = 0; i < 20; i++) {
      for (const c of candidates) {
        try {
          const st = await fs.stat(c);
          if (!st.isFile() || st.size === 0) continue;
          const fh = await fs.open(c, "r");
          const buf = Buffer.alloc(4096);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          await fh.close();
          if (bytesRead > 0 && buf.subarray(0, bytesRead).some((b) => b !== 0)) return c;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return candidates[0] || direct;

    async function walk(dir, depth) {
      if (depth > 3) return null;
      let entries = [];
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return null; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isFile() && e.name.toLowerCase() === wanted) return p;
        if (e.isDirectory()) { const r = await walk(p, depth + 1); if (r) return r; }
      }
      return null;
    }
  },
};

const BE = CFG.backend === "qb" ? qbb : CFG.backend === "swarm" ? sw : mock;

/* --------------------------- HTTP surface -------------------------------- */

/**
 * Riptide's own byte server — a piece-aware replacement for a plain file read.
 *
 * qB writes a FULL-SIZE SPARSE file: metadata lands instantly but unwritten
 * ranges are zeros. A naive createReadStream() happily serves those zeros,
 * so players decode a dead stream, stall, and reconnect forever (Anastasia at
 * 81%). rqbit never has this problem — it serves only pieces it actually has.
 *
 * This server gives Riptide the same guarantee (streamBytes.js):
 *   - reads in 256 KB chunks via a backpressure-aware Readable;
 *   - holds each chunk until it contains real (non-zero) bytes;
 *   - if it's a sparse hole, WAITS for the pieces instead of feeding zeros.
 * Sequential downloads fill the front first, so normal playback is instant;
 * a mid-file seek just pauses briefly instead of feeding garbage.
 */
function serveFile(res, file, range, method, key) {
  return fs.stat(file).then(async (st) => {
    if (st.size === 0) return j(res, 404, { error_kind: "no such torrent", human_readable: "file not found" });
    let start = 0, end = st.size - 1;
    const m = range && /bytes=(\d*)-(\d*)/.exec(range);
    if (m && m[1]) {
      start = parseInt(m[1], 10);
      if (start >= st.size) {
        res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
        return res.end();
      }
    } else if (m && m[2]) {
      // Suffix range "bytes=-N": last N bytes.
      start = Math.max(0, st.size - parseInt(m[2], 10));
    }
    if (m && m[2] && m[1]) end = Math.min(parseInt(m[2], 10), st.size - 1);
    if (isNaN(start)) start = 0;
    if (isNaN(end) || start > end) end = st.size - 1;
    if (method === "GET" && key) trackPlayback(key, start, st.size);
    const ext = path.extname(file).toLowerCase();
    const ct = { ".mkv": "video/x-matroska", ".mp4": "video/mp4", ".avi": "video/x-msvideo", ".mov": "video/quicktime" }[ext] || "application/octet-stream";
    const headers = { "Content-Type": ct, "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1) };
    if (m) headers["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(m ? 206 : 200, headers);
    if (method === "HEAD") return res.end();

    const node = await realBytesStream(file, start, end);
    node.on("error", () => { try { res.destroy(); } catch {} });
    res.on("close", () => {
      if (res.writableEnded) return;
      try { node.destroy(); } catch {}
    });
    node.pipe(res);
  }).catch(() => {
    // After res.writeHead() a 404/500 reply would throw ERR_HTTP_HEADERS_SENT
    // and crash the whole engine — just close the already-started response.
    if (res.headersSent) { try { res.destroy(); } catch {} return; }
    return j(res, 404, { error_kind: "no such torrent", human_readable: "file not found" });
  });
}
let reqMethod = "GET";

/* ------------- playback interest / prioritization plan (Tier 1) --------- */
const playbacks = new Map();  // infoHash → { position, byteRate, at, plan, isSeek, jumps }

/** Track the active playhead from Range reads; detect seeks and re-emphasize
 *  the focused file in qB. Policy comes from priorityPlan.js (adapted from
 *  TorrentPlayer's pure prioritizing logic). */
function trackPlayback(key, position, size) {
  const k = String(key || "").toLowerCase();
  const prev = playbacks.get(k);
  const r = classifyRead(prev, position, size);
  const plan = computePlan({ position: r.position, size, byteRate: r.byteRate });
  playbacks.set(k, { ...r, at: Date.now(), plan, jumps: (prev?.jumps || 0) + (r.isSeek ? 1 : 0) });
  if (r.isSeek) {
    console.log(`[engine] seek ${k.slice(0, 10)} → byte ${r.position} (jump ${Math.round(r.jumpBytes / MIB)} MiB), anchors: ${plan.anchors.map((a) => `${a.purpose}:${a.from}-${a.to}`).join(", ")}`);
    const focus = liveness.get(k)?.focus;
    if (Array.isArray(focus) && focus.length) BE.onlyFiles(k, focus).catch(() => {});
  }
  return plan;
}

/* ------------- bounded state / liveness / failover (#3 #4 #5) ----------- */
const liveness = new Map();   // id → { at, addAt, seeders, focus, alts, failed }
const MAX_STATE = 500;        // bounded memory: never grow past this
const touch = (key) => {
  const e = liveness.get(String(key));
  if (e) e.at = Date.now();
};

// Stream-first focus: HomeStream says which file it will play. Remember it so
// the engine can keep that file's pieces hot and drop the rest from state.
// (qB backend also sets real file priorities in onlyFiles.)
function setFocus(key, files) {
  const e = liveness.get(String(key));
  if (e) e.focus = files;
}

// Rolling cleanup (#5) + failover (#3): one timer, no per-request races.
setInterval(async () => {
  const now = Date.now();
  for (const [id, e] of liveness) {
    // Failover: no peers AND no bytes after 15s → drop and try the next source.
    if (!e.failed && e.alts?.length && now - e.addAt >= CFG.failoverMs) {
      try {
        const stat = await BE.stats(id);
        const snap = stat?.snapshot || {};
        const peers = Number(snap.peer_stats?.live ?? 0);
        const bytes = Number(snap.fetched_bytes ?? 0);
        if (peers === 0 && bytes === 0 && now - e.at >= CFG.failoverMs) {
          const next = e.alts.shift();
          console.log(`[engine] failover: torrent ${id} has 0 peers and 0 bytes after ${CFG.failoverMs / 1000}s — switching to ${next.slice(0, 10)}`);
          try { await BE.delete(id); } catch {}
          liveness.delete(String(id));
          const out = await BE.add(next, { body: `magnet:?xt=urn:btih:${next}`, ctype: "text/plain", trackers: [] });
          liveness.set(next, { at: now, addAt: now, seeders: await verifySeeders(next), alts: e.alts, focus: [] });
          continue;
        }
      } catch {}
    }
    // Mid-download stall recovery: a torrent can freeze at 48% with 0 B/s
    // when sequential downloading hits a missing piece or loses its peers.
    // Reannounce/resume to pull in fresh peers — never delete partial data.
    try {
      const stat = await BE.stats(id);
      const bytes = Number(stat?.snapshot?.fetched_bytes ?? stat?.snapshot?.downloaded_and_checked_bytes ?? 0);
      const total = Number(stat?.total_bytes ?? stat?.snapshot?.total_bytes ?? 0);
      const finished = stat?.finished === true || (total > 0 && bytes >= total * 0.98);
      if (!finished) {
        if (bytes > (e.bytes || 0)) {
          e.bytes = bytes;
          e.progressAt = now;
        } else if (now - (e.progressAt || e.addAt) >= CFG.stallMs && now - (e.reviveAt || 0) >= CFG.stallMs) {
          e.reviveAt = now;
          console.log(`[engine] stalled at ${bytes} bytes (${id.slice(0, 10)}, ${CFG.backend}) — reviving`);
          BE.revive(id).catch(() => {});
        }
      }
    } catch {}
    // Rolling cleanup (#5): idle torrents are deleted.
    if (now - e.at > CFG.idleMs) {
      console.log(`[engine] idle cleanup: deleting torrent ${id} (${Math.round((now - e.at) / 60000)}min idle)`);
      try { await BE.delete(id); } catch {}
      liveness.delete(id);
    }
  }
  for (const [k, p] of playbacks) if (now - p.at > CFG.idleMs) playbacks.delete(k);
  if (liveness.size > MAX_STATE) {
    for (const [id, e] of [...liveness].sort((a, b) => a[1].at - b[1].at).slice(0, liveness.size - MAX_STATE)) liveness.delete(id);
  }
}, 5000).unref?.();

// Startup sweep: after a restart, `liveness` is empty but qB may still hold
// old torrents from prior plays. Those cause HTTP 409 on add → Riptide fails →
// resolver falls to rqbit (slow). Delete qB torrents with 0 peers AND 0 bytes
// that aren't in liveness. Safe: a watched torrent has peers/bytes and would
// never be touched; any 0/0 entry is a dead leftover.
if (CFG.backend === "qb") {
  setTimeout(async () => {
    try {
      const all = await BE.list();
      let n = 0;
      for (const t of all) {
        // liveness is keyed by STABLE infoHash (not the shifting numeric id) —
        // checking by id never matched, so the sweep deleted freshly-added
        // torrents before their first peer/byte arrived.
        if (liveness.has(String(t.info_hash || "").toLowerCase())) continue;
        try {
          const s = await BE.stats(t.id);
          const snap = s?.snapshot || {};
          if (Number(snap.peer_stats?.live ?? 0) === 0 && Number(snap.fetched_bytes ?? 0) === 0) {
            await BE.delete(t.id);
            n++;
          }
        } catch {}
      }
      if (n) console.log(`[engine] startup sweep: removed ${n} dead qB torrent(s)`);
    } catch {}
  }, 8000).unref?.();
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost");
  try {
    // canary: empty-body add must answer HTTP 400 instantly (watchdog contract)
    if (req.method === "POST" && u.pathname === "/torrents") {
      const buf = await body(req);
      const ctype = req.headers["content-type"] || "";
      if (!buf.length) return j(res, 400, { error_kind: "internal_error", human_readable: "error adding torrent: error decoding" });
      let hash = /x-bittorrent/i.test(ctype) ? infoHashFromTorrent(buf) : /([a-f0-9]{40})/i.exec(buf.toString())?.[1]?.toLowerCase();
      if (!hash) return j(res, 400, { error_kind: "internal_error", human_readable: "could not parse info hash" });
      const trQ = u.searchParams.getAll("tr");
      // #2 HEALTH GATE: verify real seeders BEFORE adding. A dead swarm is
      // rejected immediately (HTTP 409), so HomeStream's resolver moves to
      // its next ranked candidate instead of stalling at 0 bytes.
      const seeders = await verifySeeders(hash);
      // -1 = scrapers unreachable (unknown, not dead) → fail OPEN rather than
      // rejecting a healthy swarm because UDP is blocked on this network.
      if (CFG.seederGate && seeders >= 0 && seeders < (CFG.minSeeders || 1)) {
        // A FINISHED torrent has 0 seeders but ALL its data — that's the
        // fastest source (serves from disk). Never reject it as dead.
        let completeOnDisk = false;
        try {
          const st = await BE.stats(hash).catch(() => null);
          const total = Number(st?.total_bytes || st?.snapshot?.total_bytes || 0);
          const got = Number(st?.snapshot?.downloaded_and_checked_bytes ?? st?.snapshot?.fetched_bytes ?? 0);
          completeOnDisk = (total > 0 && got >= total * 0.98) || st?.finished === true;
        } catch {}
        if (completeOnDisk) {
          console.log(`[engine] seeder gate: ${hash.slice(0, 10)} 0 seeders but FULLY DOWNLOADED — accepting`);
        } else {
          console.log(`[engine] seeder gate: REJECTED ${hash.slice(0, 10)} — ${seeders} real seeders`);
          return j(res, 409, { error_kind: "dead_swarm", human_readable: `no live seeders (${seeders}) — try another source`, seeders });
        }
      }
      const out = await BE.add(hash, { body: /x-bittorrent/i.test(ctype) ? buf : buf.toString(), ctype, trackers: trQ });
      // Key liveness by the STABLE hash — every downstream touch/delete uses
      // the hash in the URL, so a numeric index would never be refreshed and
      // would point at a different torrent after any add/delete.
      liveness.set(hash, {
        at: Date.now(), addAt: Date.now(), seeders,
        alts: u.searchParams.getAll("alt").map((h) => h.toLowerCase()).filter((h) => /^[a-f0-9]{40}$/.test(h)),
        focus: [],
      });
      return j(res, 200, { ...out, seeders });
    }
    if (req.method === "GET" && u.pathname === "/torrents") {
      return j(res, 200, { torrents: await BE.list() });
    }
    let m = /^\/torrents\/([^/]+)(?:\/(stats|delete|pause|start|update_only_files|stream))?(?:\/(\d+))?$/.exec(u.pathname);
    if (m) {
      const key = m[1], op = m[2], idx = m[3] ? Number(m[3]) : null;
      touch(key);
      if (req.method === "GET" && !op) return j(res, 200, await BE.detail(key));
      if (req.method === "GET" && op === "stats") return j(res, 200, await BE.stats(key));
      if (req.method === "POST" && op === "delete") { liveness.delete(String(key)); return j(res, 200, await BE.delete(key)); }
      if (req.method === "POST" && op === "pause") return j(res, 200, await BE.pause(key));
      if (req.method === "POST" && op === "start") return j(res, 200, await BE.start(key));
      if (req.method === "POST" && op === "update_only_files") {
        const b = JSON.parse((await body(req)).toString() || "{}");
        setFocus(key, b.only_files || []); // #4 stream-first focus
        return j(res, 200, await BE.onlyFiles(key, b.only_files || []));
      }
      if (req.method === "GET" && op === "stream" && idx !== null) {
        touch(key); // active playback — never clean this up
        // Swarm backend serves real pieces via TorrentPlayer's StreamServer;
        // proxy those bytes on :3031 so Riptide never reads a sparse qB file.
        if (CFG.backend === "swarm") {
          // The shim redirects to StreamServer on a random 127.0.0.1 port.
          // Never send those loopback 302s to a phone/Firestick (they'd follow
          // them to THEIR own 127.0.0.1 and get connection refused) — follow
          // the redirects here on the Pi and proxy the bytes out on :3031.
          const hash = String(key).toLowerCase();
          const target = `${SWARM_URL}/torrents/${encodeURIComponent(hash)}/stream/${idx}`;
          // Timeout ONLY until upstream headers arrive: AbortSignal.timeout()
          // would kill the body 30s in on a long-lived Range connection.
          const upstream = await openUpstream(target, req, 30000);
          if (!upstream.ok && upstream.status !== 206) {
            const msg = await upstream.text().catch(() => "");
            return j(res, upstream.status, { error_kind: "upstream_error", human_readable: msg.slice(0, 120) });
          }
          const cr = upstream.headers.get("Content-Range");
          const start = cr ? Number(/bytes\s+(\d+)-/.exec(cr)?.[1] || 0) : 0;
          const total = cr ? Number(/\/(\d+)$/.exec(cr)?.[1] || 0) : 0;
          if (req.method === "GET" && total) trackPlayback(key, start, total);
          const headers = { "Cache-Control": "no-store", "Accept-Ranges": "bytes" };
          for (const h of ["Content-Type", "Content-Range", "Content-Length", "Accept-Ranges", "Content-Disposition"]) {
            const v = upstream.headers.get(h);
            if (v) headers[h] = v;
          }
          if (!headers["Content-Type"]) headers["Content-Type"] = "video/x-matroska";
          res.writeHead(upstream.status, headers);
          if (req.method === "HEAD") return res.end();
          pipeUpstream(res, upstream);
          return;
        }
        const f = await BE.streamPath(key, idx);
        return serveFile(res, f, req.headers.range, req.method, key);
      }
    }
    if (u.pathname === "/") return j(res, 200, {
      ok: true, engine: "Riptide", backend: CFG.backend, compat: "rqbit",
      features: ["seeder-gate", "failover", "stream-first", "idle-cleanup", "playback-priority",
        ...(CFG.backend === "swarm" ? ["torrentplayer-swarm"] : [])],
      playbacks: [...playbacks.entries()].slice(-20).map(([hash, p]) => ({
        hash: hash.slice(0, 10), position: p.position, byteRate: p.byteRate,
        isSeek: p.isSeek, jumps: p.jumps, window: p.plan.window, anchors: p.plan.anchors,
      })),
    });
    return j(res, 404, { error: "not found" });
  } catch (e) {
    if (res.headersSent) { try { res.destroy(); } catch {} return; }
    return j(res, 500, { error_kind: "internal_error", human_readable: String(e?.message || e).slice(0, 120) });
  }
}).listen(PORT, () => console.log(`Riptide (${CFG.backend}) on http://127.0.0.1:${PORT}`));
