import fs from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import { FALLBACK_TRACKERS } from "./trackers";

/**
 * qBittorrent (headless) as the torrent engine.
 *
 * The app talks to qBittorrent's WebUI API on localhost: qB does the actual
 * swarm work with sequential downloading (made for streaming), and we serve
 * the file bytes off its disk with Range requests. If no qBittorrent config
 * exists, everything here returns null and the webtorrent engine handles it
 * — both engines can coexist on the same box.
 *
 * Config: .data/qbittorrent.json
 *   { "host": "http://127.0.0.1:8080", "user": "admin", "pass": "..." }
 */

const CONFIG_PATH = path.join(process.cwd(), ".data", "qbittorrent.json");

let cookie = null;
let cookieAt = 0;

/** A full-size sparse file passes stat.size but contains only holes. Check the
 *  head for real bytes before handing a file to a player — an all-zero file
 *  gives VLC a valid 206 and a black screen. */
async function hasRealBytes(file) {
  try {
    const fh = await fs.open(file, "r");
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    await fh.close();
    return bytesRead > 0 && buf.subarray(0, bytesRead).some((b) => b !== 0);
  } catch { return false; }
}

async function cfg() {
  try {
    const c = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
    if (c && c.host) return c;
    return null;
  } catch {
    return null;
  }
}

async function api(c, method, apiPath, body, isForm) {
  const headers = { Cookie: cookie || "" };
  let payload;
  if (body && isForm) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(body).toString();
  } else if (body) {
    payload = body;
  }
  const res = await fetch(`${c.host}${apiPath}`, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 403) { // session expired
    cookie = null;
    throw new Error("qbittorrent auth expired");
  }
  return res;
}

async function login(c) {
  if (cookie && Date.now() - cookieAt < 10 * 60 * 1000) return;
  const res = await fetch(`${c.host}/api/v2/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: c.user || "admin", password: c.pass || "" }).toString(),
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  const sc = res.headers.get("set-cookie") || "";
  // Success shapes:
  //  - 4.x: HTTP 200, body "Ok.", SID cookie
  //  - 5.x: HTTP 204 with a SID cookie
  //  - 5.x with "bypass authentication for localhost" ON: HTTP 204 and NO
  //    cookie — subsequent API calls need no cookie at all (that's the point
  //    of the bypass), so an auth-less session is a valid login here.
  if (res.ok && (sc.includes("SID=") || res.status === 204 || /Ok/.test(text))) {
    cookie = /SID=[^;]+/.exec(sc)?.[0] || "";
    cookieAt = Date.now();
    return;
  }
  throw new Error(`qbittorrent login failed (HTTP ${res.status}, cookie: ${sc.includes("SID=") ? "yes" : "no"})`);
}

async function withSession(c, method, apiPath, body, isForm) {
  try {
    return await api(c, method, apiPath, body, isForm);
  } catch (e) {
    if (/auth expired/.test(String(e))) {
      cookie = null;
      await login(c);
      return api(c, method, apiPath, body, isForm);
    }
    throw e;
  }
}

/** Pick the video file from qB's file list — same rules as the webtorrent picker. */
export function pickQbVideoFile(files, nameHint) {  const vids = files.filter((f) => /\.(mp4|mkv|avi|webm|mov|m4v|ts|mpg|wmv|flv)$/i.test(f.name));
  if (!vids.length) return null;
  const want = (nameHint || "").toUpperCase();
  const m = want.match(/S(\d{1,2})E(\d{1,3})/);
  if (m) {
    // Bare-number packs ("Show - 001.mkv") have no SxxEyy — also match the
    // episode number at the end of the base name (same rule as lib/rqbit.js).
    // "1x01"-style names count too.
    const baseEpRe = new RegExp(`(?:[^0-9]|^)0*${Number(m[2])}\\.(?:mkv|mp4|avi|webm|mov|m4v|ts)`, "i");
    const altEpRe = new RegExp(`(?:[^\\d]|^)0*${Number(m[1])}x0*${Number(m[2])}(?:[^\\d]|$)`, "i");
    const scored = vids.map((f) => {
      const base = (f.name.split(/[\\/]/).pop() || "").toUpperCase();
      const fm = f.name.toUpperCase().match(new RegExp(`S0*${m[1]}E0*${m[2]}\\D`));
      const s = fm ? 2 : (altEpRe.test(f.name.toUpperCase()) ? 2 : (baseEpRe.test(base) ? 2 : (f.name.toUpperCase().includes(`S${m[1]}`) ? 1 : 0)));
      return { f, s };
    }).sort((a, b) => b.s - a.s);
    if (scored[0].s > 0) return scored[0].f;
  }
  return vids.sort((a, b) => b.size - a.size)[0];
}

const MIME = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime",
  ".mkv": "video/x-matroska", ".webm": "video/webm", ".avi": "video/x-msvideo",
  ".ts": "video/mp2t", ".flv": "video/x-flv", ".mpg": "video/mpeg", ".wmv": "video/x-ms-wmv",
};

/** Stream-only focus: qB's default is to download EVERY file in the torrent
 *  (season packs = entire seasons on disk). For streaming we only need the
 *  one video file being watched — set every other file to "skip" (0) and the
 *  picked one to normal (1). Sequential download stays on for streaming.
 *  Best-effort: if priority setting fails, hoarding resumes — harmless. */
async function qbFocusFile(c, infoHash, files, picked) {
  try {
    const idx = files.findIndex((f) => f.name === picked.name);
    if (idx < 0 || files.length <= 1) return;
    // Only send priorities that need changing — qB chokes on huge bodies.
    const changes = [];
    files.forEach((f, i) => {
      const want = i === idx ? 1 : 0;
      if ((f.priority || 0) !== want) changes.push(`id=${i}&priority=${want}`);
    });
    if (!changes.length) return;
    // filePrio accepts one file per call: hash, id, priority
    for (let i = 0; i < files.length; i++) {
      const want = i === idx ? 1 : 0;
      if ((files[i].priority || 0) === want) continue;
      await withSession(c, "POST", "/api/v2/torrents/filePrio", {
        hash: infoHash, id: String(i), priority: String(want),
      }, true).catch(() => {});
    }
    console.log(`[qb] file focus: ${files.length} files → downloading only "${picked.name}"`);
  } catch {}
}

/**
 * Ensure the torrent is added to qBittorrent and a video file exists.
 * Returns { filePath, size, name } — the on-disk file to range-read.
 */
/**
 * Quick existence+progress check for a hash — used by the stream route to
 * short-circuit to qB when qB ALREADY holds the torrent with data (fallback
 * engines keep state across retry storms; knocking on rqbit first wastes the
 * client's patience re-resolving metadata on a weak swarm).
 */
export async function qbTorrentProgress(infoHash) {
  try {
    const c = await cfg();
    if (!c) return null;
    const res = await withSession(c, "GET", `/api/v2/torrents/info?hash=${infoHash}`);
    if (!res.ok) return null;
    const arr = await res.json().catch(() => []);
    const t = arr.find((x) => x.hash?.toLowerCase() === infoHash);
    return t ? { progress: Number(t.progress) || 0, dlspeed: Number(t.dlspeed) || 0 } : null;
  } catch {
    return null;
  }
}

export async function qbEnsureTorrent({ infoHash, nameHint, trackers, waitMs = 120000 }) {  const c = await cfg();
  if (!c) return null;

  await login(c);

  // Already added?
  let info = null;
  const existing = await withSession(c, "GET", `/api/v2/torrents/info?hash=${infoHash}`);
  if (existing.ok) {
    const arr = await existing.json().catch(() => []);
    info = arr.find((t) => t.hash?.toLowerCase() === infoHash) || null;
  }
  if (!info) {
    // Tracker injection (Stremio's trick): the addon's sources list carries
    // live trackers — querying 20 of them at once finds peers in seconds,
    // where DHT-crawling alone can take 30+ s or die on sparse swarms.
    const trs = [...(trackers || []), ...FALLBACK_TRACKERS];
    const magnet = `magnet:?xt=urn:btih:${infoHash}` +
      trs.map((t) => `&tr=${encodeURIComponent(t)}`).join("");
    const add = await withSession(c, "POST", "/api/v2/torrents/add", {
      urls: magnet,
      sequentialDownload: "true",
      firstLastPiecePrio: "true",
    }, true);
    if (!add.ok) throw new Error("qbittorrent rejected the magnet");
  }

  // Wait for metadata + a video file, then for the first bytes to land.
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const filesRes = await withSession(c, "GET", `/api/v2/torrents/files?hash=${infoHash}`);
    if (filesRes.ok) {
      const files = await filesRes.json().catch(() => []);
      const pick = pickQbVideoFile(files, nameHint);
      if (pick) {
        // Stream-only: skip every other file in the pack so a season torrent
        // costs one episode of disk, not a whole season (the 2026-11-13
        // disk-full incident: 98 GB of hoarded packs in ~/Downloads).
        await qbFocusFile(c, infoHash, files, pick);
        // content_path/save_path from torrents/info
        const infoRes = await withSession(c, "GET", `/api/v2/torrents/info?hash=${infoHash}`);
        const arr = infoRes.ok ? await infoRes.json().catch(() => []) : [];
        const t = arr.find((x) => x.hash?.toLowerCase() === infoHash);
        if (t) {
          const base = t.content_path || t.save_path || "";
          const save = t.save_path || "";
          // qB can leave a stale full-size SPARSE placeholder at one of these
          // paths while bytes land in another. Pick the candidate that actually
          // has data at its head — not merely an existing file (black screen).
          const candidates = [
            files.length === 1 ? base : null,
            path.join(save, pick.name),
            path.join(base, path.basename(pick.name)),
          ].filter(Boolean);
          const done = Math.max(Number(t.downloaded ?? 0), Number(t.total_done ?? 0));
          for (const full of candidates) {
            try {
              const st = await fs.stat(full);
              if (st.isFile() && st.size > 0 && done > 0 && await hasRealBytes(full)) {
                return { filePath: full, size: pick.size, name: pick.name, qbHash: infoHash };
              }
            } catch {}
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("qBittorrent: no video data arrived in time");
}

/**
 * Serve a byte range of a qB-managed file. Returns a Node stream or null.
 */
export function qbReadRange(filePath, start, end) {
  return createReadStream(filePath, { start, end });
}

export async function qbAvailable() {
  return !!(await cfg());
}

/** Delete a torrent AND its files from qB (logs in with the server's own
 *  credentials — no cookie needed from callers). */
export async function qbDeleteTorrent(infoHash) {
  const c = await cfg();
  if (!c) return "not configured";
  try {
    await login(c);
    const res = await api(c, "POST", "/api/v2/torrents/delete", {
      hashes: String(infoHash).toLowerCase(), deleteFiles: "true",
    }, true);
    return res.ok ? "deleted" : `HTTP ${res.status}`;
  } catch (e) { return String(e?.message || e).slice(0, 80); }
}
