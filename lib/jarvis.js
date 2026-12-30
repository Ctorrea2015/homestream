import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { enqueueProjectorCommand, projectorHeartbeatAge } from "./projectorChannel.js";
import { readEpg, resolveProgrammes } from "./epg.js";
import { readIptv } from "./iptv.js";
import { executePhoneAction } from "./phoneAgent.js";

/**
 * JARVIS — natural-language control layer for HomeStream.
 * Exposes a small, SAFE tool set to Gemini: only these three actions can run.
 * No arbitrary shell commands. Each tool validates its arguments and reports
 * "not configured" (never crashes) when its hardware isn't set up yet.
 */
const cfgPath = () => path.join(process.cwd(), ".data", "jarvis.json");

// The channel list is ~6 MB. Jarvis refetched it on every channel command,
// adding ~0.5s each time. Cache briefly (globalThis survives hot reloads).
const CHANNEL_TTL = 30 * 1000;
async function channelsFor(cfg) {
  const g = globalThis;
  if (!g.__hsJarvisChannels) g.__hsJarvisChannels = { at: 0, data: null };
  const c = g.__hsJarvisChannels;
  if (c.data && Date.now() - c.at < CHANNEL_TTL) return c.data;
  const base = String(cfg.serverBase || "").replace(/\/$/, "");
  const r = await fetch(`${base}/api/tv`, { signal: AbortSignal.timeout(10000) });
  c.data = await r.json();
  c.at = Date.now();
  return c.data;
}

export async function jarvisConfig() {
  let file = {};
  try { file = JSON.parse(await fs.readFile(cfgPath(), "utf8")); } catch {}
  return {
    apiKey: process.env.GEMINI_API_KEY || file.apiKey || "",
    model: file.model || process.env.GEMINI_MODEL || "gemini-3.8-flash",
    // Local Ollama fallback — zero quota, works offline. Only used when all
    // Gemini models are quota-exhausted/unavailable.
    ollama: {
      enabled: file.ollama?.enabled ?? true,          // try it automatically on 429
      base: file.ollama?.base || "http://127.0.0.1:11434",
      model: file.ollama?.model || "lfm3:1.7b",
      // Optional vision model (e.g. "llava" / "qwen2.5vl") for describing phone screenshots
      // when Gemini isn't available. Empty = text-only local model (uses UI elements instead).
      visionModel: file.ollama?.visionModel || process.env.OLLAMA_VISION_MODEL || "",
      only: !!file.ollama?.only,                      // true = never call a cloud model
    },
    // Optional Ollama Cloud backend (e.g. deepseek-v4.1-flash:cloud) — fast
    // tool calling without a Gemini key, used when no Gemini key is configured.
    cloud: {
      apiKey: process.env.OLLAMA_API_KEY || process.env.OLLAMA_CLOUD_API_KEY || file.cloud?.apiKey || "",
      base: file.cloud?.base || "https://ollama.com",
      model: file.cloud?.model || "deepseek-v4.1-flash",
    },
    broadlink: {
      enabled: !!file.broadlink?.enabled,
      script: file.broadlink?.script || path.join(process.cwd(), "scripts", "broadlink_ir.py"),
      codes: file.broadlink?.codes || {},   // { on: "<hex>", off: "<hex>" }
    },
    firetv: {
      enabled: !!file.firetv?.enabled,
      adbPath: file.firetv?.adbPath || "adb",
      host: file.firetv?.host || "",        // "192.168.x.x:5555" (default)
      // Current Fire TV is the bedroom one; living room added via the app.
      devices: file.firetv?.devices || (file.firetv?.host
        ? { bedroom: file.firetv.host } : {}),
      package: file.firetv?.package || "com.homestream.tv",
      player: file.firetv?.player || "",   // "nova" | "mpv" | "homestream"
    },
    // Local Pocket TTS (free, CPU-only, voice cloning from a sample). When
    // running, the Pi uses this instead of the paid Eleven Labs API.
    pockettts: {
      base: process.env.POCKETTTS_BASE || file.pockettts?.base || "http://127.0.0.1:8000",
    },
    // Eleven Labs TTS — the key stays on the Pi, never in the iPhone app.
    // Replies are generated server-side in the user's chosen Jarvis voice.
    elevenlabs: {
      apiKey: process.env.ELEVENLABS_API_KEY || file.elevenlabs?.apiKey || "",
      voiceId: file.elevenlabs?.voiceId || "v1NpUzcHsKghFkhu2Hd6",
      model: file.elevenlabs?.model || "eleven_turbo_v2_5",
    },
    // Host the Pi should use when building stream URLs for the Fire TV.
    serverBase: file.serverBase || "http://127.0.0.1:3000",
  };
}

/** Run a child process, capturing output, with a timeout. */
function run(cmd, args, ms = 20000) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = "", err = "";
    p.stdout?.on("data", (d) => { out += d.toString(); });
    p.stderr?.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, ms);
    p.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, output: String(e?.message || e) }); });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: (out + err).trim().slice(0, 800) });
    });
  });
}

// Short-lived title-search cache. Repeating the same command (or the app and
// Missy both looking up a title) used to hit the addons twice.
const titleSearchCache = new Map(); // "q|type" → { at, data }
const TITLE_SEARCH_TTL = 60 * 1000;

/** TOOL 1 — search a title and start its top torrent through the resolver. */
/** Pull the first 16 MiB into Riptide/qB's disk cache in the background while
 *  Missy speaks her reply, so the player's initial Range reads hit real bytes
 *  immediately. Bounded and silent — failure never affects playback. */
function prewarmStream(streamUrl, maxBytes = 16 * 1024 * 1024) {
  try {
    const url = new URL(streamUrl, "http://127.0.0.1:3000");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    (async () => {
      const r = await fetch(url.toString(), {
        headers: { Range: `bytes=0-${maxBytes - 1}`, "User-Agent": "HomeStream/1.0" },
        signal: controller.signal,
      });
      if (!r.ok && r.status !== 206) return;
      let got = 0;
      const reader = r.body?.getReader();
      if (reader) {
        while (got < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          got += value?.length || 0;
        }
        await reader.cancel().catch(() => {});
      }
      if (got > 0) console.log(`[jarvis] prewarm ${(url.searchParams.get("infoHash") || "").slice(0, 10)}: ${Math.round(got / 1048576)} MiB`);
    })().catch(() => {}).finally(() => clearTimeout(timer));
  } catch {}
}

export async function toolPlayMovie({ title, type = "movie", season, episode, year }, cfgArg = null, command = "") {
  let q = String(title || "").trim().slice(0, 120);
  // Small models often strip the distinguishing part of a title ("Barbie as
  // Rapunzel" -> "Barbie"), which then picks the wrong movie. When the raw
  // user command contains the full title, prefer it over the model's arg.
  const raw = String(command || "").trim();
  const playCmd = raw.match(/(?:play|watch|start|put on)\s+(.+?)(?:\s+(?:season|episode|s\d|e\d)\b.*)?$/i);
  let fromCmd = playCmd ? playCmd[1].trim() : "";
  // Strip device cues so "play Titanic on the projector" searches "Titanic".
  fromCmd = fromCmd
    .replace(/\s+(?:on|to|onto)\s+(?:the\s+)?(?:projector|tv|telly|television|fire\s?tv|fire\s?stick|firestick|big\s+screen)\b.*$/i, "")
    .trim();
  if (fromCmd.length >= q.length) q = fromCmd.slice(0, 120);
  if (!q) return { ok: false, error: "No title given" };
  // Season/episode in the command ALWAYS means a series — never trust a
  // small model's type arg (it searched movies and picked "Playboy: Women of
  // Fear Factor" for "Fear Factor S01E03").
  const isSeries = Number(season) > 0 || Number(episode) > 0 || type === "series";
  const searchType = isSeries ? "series" : "movie";
  const cfg = cfgArg || await jarvisConfig();
  const base = cfg.serverBase.replace(/\/$/, "");

  // 1. Find IMDb id via the app's own addon search (no new scraping code).
  const searchKey = `${q.toLowerCase()}|${searchType}`;
  const cached = titleSearchCache.get(searchKey);
  let search = cached && Date.now() - cached.at < TITLE_SEARCH_TTL ? cached.data : null;
  if (!search) {
    const t0 = Date.now();
    try {
      const r = await fetch(`${base}/api/addons/search?q=${encodeURIComponent(q)}&type=${searchType}`, {
        signal: AbortSignal.timeout(15000),
      });
      search = await r.json();
    } catch (e) { return { ok: false, error: `Search failed: ${String(e?.message || e).slice(0, 80)}` }; }
    console.log(`[jarvis] title search "${q}": ${Date.now() - t0}ms`);
    if (titleSearchCache.size > 50) titleSearchCache.delete(titleSearchCache.keys().next().value);
    titleSearchCache.set(searchKey, { at: Date.now(), data: search });
  } else {
    console.log(`[jarvis] title search "${q}": cache hit`);
  }
  const metas = search?.metas || [];
  // Prefer an EXACT title match over a variant ("Playboy: Women of Fear
  // Factor"), then any IMDb result. If the user said a year (or it's in the
  // title, e.g. "Barbie in the Nutcracker 2001"), prefer that year — otherwise
  // the 2026 remake wins over the 2001 film they actually wanted.
  // Strip trailing years/release tags so "Monster-in-Law (2005)" and
  // "Monster.In.Law.2005.1080p..." both normalize to "monsterinlaw".
  const norm = (s) => String(s || "").toLowerCase()
    .replace(/\b(19|20)\d{2}\b/g, "")
    .replace(/\b(1080p|720p|480p|2160p|webrip|bluray|bdrip|x264|x265|hdrip|web-dl|hdtv|aac|ac3|dd5|10bit|yts|rarbg|rbg)\b/gi, "")
    .replace(/[^a-z0-9]/g, "");
  const needle = norm(q.replace(/\b(19|20)\d{2}\b/g, ""));
  const wantedYear = String(year || (q.match(/\b(?:19|20)\d{2}\b/) || [""])[0]);
  // Ambiguous exact names ("Anastasia": 1997 animated vs 1956 live-action) —
  // prefer the higher IMDb-rated entry instead of whichever addon answered first.
  const ratingOf = (m) => Number(m.rating || 0) || 0;
  const byQuality = (a, b) => ratingOf(b) - ratingOf(a) || Number(b.year || 0) - Number(a.year || 0);
  const exact = metas.filter((m) => norm(m.name) === needle && /^tt\d+$/.test(m.id)).sort(byQuality);
  const hits = [];
  if (wantedYear) {
    const y = exact.find((m) => String(m.year || "").startsWith(wantedYear));
    if (y) hits.push(y);
  }
  // Only EXACT-name matches — never fall back to unrelated variants like
  // "Barbie and the Magic of the Pegasus" for "Barbie in the Nutcracker".
  hits.push(...exact);
  // If there's no exact name at all, allow a close prefix match ("The
  // Nutcracker" -> "The Nutcracker and the Four Realms"), but only then.
  if (!hits.length) {
    hits.push(...metas.filter((m) => /^tt\d+$/.test(m.id) &&
      (norm(m.name).startsWith(needle) || needle.startsWith(norm(m.name)))).sort(byQuality));
  }
  const hit = hits[0];
  if (!hit) return { ok: false, error: `No results for "${q}"` };

  // 2. Resolve each candidate in order. Two films can share an exact name
  //    (Barbie in the Nutcracker 2001 vs 2026) — if the first has no torrents,
  //    try the next instead of telling the user "no sources".
  const tResolve = Date.now();
  let lastErr = "No playable source";
  // Try the top few exact-name candidates, then a few other results.
  for (const m of hits.slice(0, 5)) {
    let resolved;
    try {
      const id = isSeries && Number(season) > 0 && Number(episode) > 0
        ? `${m.id}:${Number(season)}:${Number(episode)}` : m.id;
      const q2 = new URLSearchParams({ id, type: isSeries ? "series" : "movie" });
      if (isSeries && Number(season) > 0) q2.set("s", String(Number(season)));
      if (isSeries && Number(episode) > 0) q2.set("e", String(Number(episode)));
      const r = await fetch(`${base}/api/torrent/resolve?${q2}`, {
        signal: AbortSignal.timeout(90000),
      });
      resolved = await r.json();
    } catch (e) { lastErr = `Resolve failed: ${String(e?.message || e).slice(0, 80)}`; continue; }
    if (resolved?.ok && resolved?.streamUrl) {
      // Reply on FIRST BYTES (fast, ~20-30s total) — don't wait for the full
      // download. A brief grace just confirms real head bytes exist; the
      // player's own buffering + the torrent's sequential download handle
      // the rest. (Full-completion waiting added up to 100s — too slow.)
      const ih = (resolved.streamUrl.match(/infoHash=([a-f0-9]{40})/i) || [])[1];
      if (ih) {
        try {
          const st = await fetch(`http://127.0.0.1:3031/torrents/${ih}/stats`,
            { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null);
          if (Number(st?.snapshot?.fetched_bytes || 0) === 0) {
            await new Promise((r) => setTimeout(r, 3000));
          }
        } catch {}
      }
      // Background pre-warm of the first 16 MiB while Missy speaks — the player
      // then reads already-downloaded bytes instead of waiting on a cold swarm.
      // Fire-and-forget, bounded to 60s; never delays the reply.
      prewarmStream(resolved.streamUrl);
      console.log(`[jarvis] resolve "${q}" -> ${m.name} (${m.year || "?"}): ${Date.now() - tResolve}ms`);
      return {
        ok: true,
        title: m.name,
        imdbId: m.id,
        year: m.year || "",
        engine: resolved.engine,
        streamUrl: resolved.streamUrl,
      };
    }
    lastErr = resolved?.error || lastErr;
  }
  return { ok: false, error: lastErr };
}

/** Send a stored BroadLink IR code (volup/voldown/mute TV). */
async function sendIR(action) {
  const cfg = await jarvisConfig();
  if (!cfg.broadlink.enabled) {
    return { ok: false, error: "BroadLink not configured — set broadlink.enabled in .data/jarvis.json" };
  }
  const r = await run("python3", [cfg.broadlink.script, action], 20000);
  return { ok: r.ok, action, output: r.output || (r.ok ? "ok" : "failed") };
}

/** The projector's power code is a TOGGLE (same code turns it on and off).
 *  Track the last known state so "turn on" never toggles an already-on
 *  projector off. Persisted to disk so it survives server restarts. */
const PROJECTOR_STATE_PATH = path.join(process.cwd(), ".data", "projector-state.json");
// A tracked state older than this is treated as unknown — the projector may
// have been rebooted, put in standby, or toggled from the BroadLink app. In
// that case a "turn on/off" request is honored with a real toggle instead of
// being wrongly skipped as a no-op.
const PROJECTOR_STATE_TTL = 10 * 60 * 1000;
async function projectorState() {
  let stored = null;
  try {
    const j = JSON.parse(await fs.readFile(PROJECTOR_STATE_PATH, "utf8"));
    if (typeof j.on === "boolean" && typeof j.at === "number") stored = j;
  } catch {}
  // A state written moments ago (by a toggle or a "it's on/off" report) is the
  // most recent truth — prefer it so a rapid repeat doesn't re-toggle based
  // on a heartbeat that hasn't gone stale yet.
  if (stored && Date.now() - stored.at < 8000) return stored.on;
  // Otherwise the app's poll is a live power heartbeat: fresh (<30s) = ON,
  // stale = OFF. This beats older manual state, which drifts when the
  // projector is toggled by the remote/app.
  const hbAge = await projectorHeartbeatAge();
  if (hbAge != null) return hbAge < 30000;
  // No heartbeat yet (app never polled) — fall back to expiring manual state.
  if (stored && Date.now() - stored.at < PROJECTOR_STATE_TTL) return stored.on;
  return null;
}
async function setProjectorState(on) {
  try {
    await fs.mkdir(path.dirname(PROJECTOR_STATE_PATH), { recursive: true });
    await fs.writeFile(PROJECTOR_STATE_PATH, JSON.stringify({ on, at: Date.now() }));
  } catch {}
}

/** TOOL 2 — power the mini projector. Only sends the toggle when the
 *  requested state differs from the tracked state. */
export async function toolProjector({ action }, cfg = null, command = "") {
  // If the user is *reporting* the projector's state rather than requesting a
  // change ("the projector is already on/off", "sync the projector"), record it
  // without toggling. Small local models often mis-route these to a power call.
  const spoken = String(command || "").toLowerCase();
  const report = /\b(?:projector|it)\s+(?:is|'s|already|currently)\s+(on|off)\b|\b(?:sync|set)\s+(?:the\s+)?projector(?:\s+state)?\s+(?:to\s+)?(on|off)\b/.exec(spoken);
  if (report) {
    const stated = (report[1] || report[2]).toLowerCase();
    await setProjectorState(stated === "on");
    return { ok: true, action: stated, output: `projector state recorded as ${stated}`, synced: true };
  }
  const a = String(action || "").toLowerCase();
  if (!["on", "off"].includes(a)) return { ok: false, error: "action must be 'on' or 'off'" };
  const want = a === "on";
  const current = await projectorState();
  if (current === want) {
    return { ok: true, action: a, output: `projector already ${a}`, skipped: true };
  }
  // Send the verified HY300 code directly (hello + exact base64) — a stale
  // or mistyped code in broadlink.json must never block projector control.
  const jcfg = await jarvisConfig();
  const r = await run("python3", [jcfg.broadlink.script, "send-hy300"], 20000);
  if (r.ok) await setProjectorState(want);
  return { ok: r.ok, action: a, output: r.output || (r.ok ? "ok" : "failed") };
}

/** Send a command to the HomeStream app on the projector via the polling
 *  channel. The app handles play (stream URL), channel (index), and playback
 *  controls (pause/play/stop/rewind/forward). */
export async function toolProjectorCmd({ action, url, title, index, value }, cfg = null, command = "") {
  const a = String(action || "").toLowerCase();
  if (!["play", "channel", "control"].includes(a)) {
    return { ok: false, error: "action must be 'play', 'channel', or 'control'" };
  }
  const cmd = { action: a };
  if (a === "play") {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: "play requires a valid http(s) stream URL" };
    }
    // The projector is on the LAN only — rewrite a Tailscale/host URL to the
    // Pi's LAN IP so the app can actually reach the stream.
    cmd.url = lanStreamUrl(url);
    cmd.title = String(title || "HomeStream");
  } else if (a === "channel") {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0) return { ok: false, error: "channel requires a non-negative index" };
    cmd.index = i;
    cmd.title = String(title || "Live TV");
  } else {
    const v = String(value || "").toLowerCase();
    if (!["pause", "play", "play_pause", "stop", "rewind", "forward"].includes(v)) {
      return { ok: false, error: "control value must be pause/play/play_pause/stop/rewind/forward" };
    }
    cmd.value = v;
  }
  const saved = await enqueueProjectorCommand(cmd);
  return { ok: true, action: a, command: saved, output: `queued ${a} for projector` };
}

/** Record the physical state without sending IR — for when the remote or
 *  BroadLink app was used, so Missy's tracking stays in sync. */
export async function toolProjectorSync({ action }) {
  const a = String(action || "").toLowerCase();
  if (!["on", "off"].includes(a)) return { ok: false, error: "action must be 'on' or 'off'" };
  await setProjectorState(a === "on");
  return { ok: true, action: a, output: `projector state recorded as ${a}` };
}

/** TOOL — control projector (and Samsung TV) volume/mute via BroadLink IR.
 *  The BroadLink blaster is aimed at the HY300 projector, so these codes
 *  control the projector's volume. */
export async function toolTVVolume({ action }) {
  const a = String(action || "").toLowerCase().replace(/[\s-]+/g, "_");
  const map = { volume_up: "volup", vol_up: "volup", up: "volup",
                volume_down: "voldown", vol_down: "voldown", down: "voldown", mute: "mute" };
  const ir = map[a];
  if (!ir) return { ok: false, error: `Unknown volume action "${action}" (volume_up, volume_down, mute)` };
  return sendIR(ir);
}

/** Control the Samsung TV via standard Samsung IR codes (BroadLink). */
export async function toolTVControl({ action }) {
  const a = String(action || "").toLowerCase().replace(/[\s-]+/g, "_");
  const map = {
    power: "tv_power", on: "tv_power", off: "tv_power", toggle: "tv_power",
    volume_up: "tv_volup", vol_up: "tv_volup", up: "tv_volup",
    volume_down: "tv_voldown", vol_down: "tv_voldown", down: "tv_voldown",
    mute: "tv_mute", source: "tv_source", input: "tv_source",
    channel_up: "tv_chup", ch_up: "tv_chup", next_channel: "tv_chup",
    channel_down: "tv_chdown", ch_down: "tv_chdown", prev_channel: "tv_chdown", previous_channel: "tv_chdown",
  };
  const ir = map[a];
  if (!ir) return { ok: false, error: `Unknown Samsung TV action "${action}" (power, volume_up, volume_down, mute, source, channel_up, channel_down)` };
  return sendIR(ir);
}

/** The Fire TV is LAN-only — rewrite a Tailscale/phone Host URL to the Pi's LAN IP. */
export function lanStreamUrl(raw) {
  try {
    const u = new URL(raw);
    // The Fire TV is LAN-only — rewrite loopback (127.0.0.1:3031 from
    // Riptide/rqbit) AND Tailscale hostnames to the Pi's LAN IP, while
    // leaving addresses already on the LAN untouched.
    if (!/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname)) {
      let lan = null;
      for (const list of Object.values(os.networkInterfaces())) {
        for (const ni of list || []) {
          if (ni.family !== "IPv4" || ni.internal) continue;
          if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ni.address)) { lan = ni.address; break; }
        }
        if (lan) break;
      }
      if (lan) u.hostname = lan;
    }
    return u.toString();
  } catch { return raw; }
}

/** Resolve a Fire TV name ("living room", "bedroom") to its ADB host. */
function firetvHost(cfg, named) {
  const name = String(named || "").toLowerCase().trim();
  if (!name) return cfg.firetv.host || "";
  const devices = cfg.firetv.devices || {};
  const key = Object.keys(devices).find((k) => k.toLowerCase() === name ||
    k.toLowerCase().includes(name) || name.includes(k.toLowerCase()));
  if (key) return devices[key];
  // Bare host passed directly.
  if (/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(name)) return name;
  return cfg.firetv.host || "";
}

/** ADB args pinned to one device (pass as the `args` of `run(adbPath, args)`).
 *  With two Fire TVs connected, plain `adb shell ...` fails with
 *  "more than one device/emulator" — always use -s. */
function adbFor(host, args) {
  return ["-s", host, ...args];
}

/** Which mpv player is installed on this Firestick: "nova" (mpvNova, TV-first),
 *  "mpv" (mpv-android), or "" (use HomeStream TV's built-in LibVLC). Cached
 *  briefly so multiple casts don't each spawn extra ADB commands. */
async function detectMpvPlayer(adbPath, host) {
  if (!host) return "";
  const g = globalThis;
  const cache = (g.__hsMpvInstalled ||= new Map());
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < 10000) return hit.player || "";
  const nova = await run(adbPath, ["-s", host, "shell", "pm", "list", "packages", "app.mpvnova.player"], 8000)
    .catch(() => ({ ok: false, output: "" }));
  let player = nova.ok && /app\.mpvnova\.player/.test(String(nova.output || "")) ? "nova" : "";
  if (!player) {
    const mpv = await run(adbPath, ["-s", host, "shell", "pm", "list", "packages", "is.xyz.mpv"], 8000)
      .catch(() => ({ ok: false, output: "" }));
    if (mpv.ok && /is\.xyz\.mpv/.test(String(mpv.output || ""))) player = "mpv";
  }
  cache.set(host, { player, at: Date.now() });
  return player;
}

/** TOOL 3 — launch HomeStream on the Fire TV and open a specific stream. */
export async function toolFireTV({ streamUrl, title = "", device = "", player = "" }) {
  const url = lanStreamUrl(String(streamUrl || "").trim());
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: "streamUrl must be an http(s) URL" };
  // Small local models invent URLs ("https://example.com/movie"). Only our
  // own stream endpoints are playable on the Fire Stick — reject anything
  // else so the server can resolve the real movie instead. Tier 2 Riptide
  // returns /torrents/<hash>/stream/<idx> directly from its swarm backend.
  if (!/\/(api\/torrent\/stream|api\/iptv\/|torrents\/[0-9a-f]+\/stream\/\d+)/i.test(url)) {
    return { ok: false, error: "streamUrl must come from play_movie, play_channel or play_team" };
  }
  const cfg = await jarvisConfig();
  const f = cfg.firetv;
  const fireHost = firetvHost(cfg, device);
  if (!f.enabled || !fireHost) {
    return { ok: false, error: "Fire TV ADB not configured — add .data/jarvis.json (see JARVIS.md)" };
  }
  // encodeURIComponent leaves ( ) ! ' * unescaped — Android's shell treats
  // them as syntax ("The Matrix (1999)" broke every cast). Encode them too.
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const deep = `homestream://play?url=${enc(url)}&title=${enc(title)}`;
  // Prefer mpvNova (Android TV-first fork of mpv-android, MIT) then mpv-android
  // when installed on the Firestick — direct LAN stream, better codec support
  // (MKV/HEVC/DDP) than HomeStream TV's LibVLC. Auto-detected via ADB so no
  // iOS IPA update is needed.
  const want = String(player || "").toLowerCase() || String(f.player || "").toLowerCase();
  const choosePkg = async (host) => {
    const detected = want === "nova" ? "nova" : want === "mpv" ? "mpv"
      : want === "homestream" ? "" : await detectMpvPlayer(f.adbPath, host);
    return detected === "nova" ? "app.mpvnova.player" : detected === "mpv" ? "is.xyz.mpv" : "";
  };
  const buildLaunch = (pkg) => {
    // Both mpvNova and mpv-android export .MPVActivity. Launch it explicitly:
    // mpvNova's package-level VIEW intent resolves to a transparent trampoline
    // (ExternalPlayerActivity) that can exit without ever showing a window.
    if (pkg === "app.mpvnova.player" || pkg === "is.xyz.mpv") {
      return ["shell", "am", "start", "-n", `${pkg}/.MPVActivity`,
        "-a", "android.intent.action.VIEW", "-d", `'${url}'`, "-t", "video/*"];
    }
    return ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", deep];
  };
  let activeHost = fireHost;
  let mpvPkg = await choosePkg(fireHost);
  let launchArgs = buildLaunch(mpvPkg);
  const steps = [];
  const launch = async () => run(f.adbPath, adbFor(activeHost, launchArgs), 15000);

  let r = await run(f.adbPath, ["connect", fireHost], 15000);
  steps.push(`connect: ${r.output || "ok"}`);
  if (!r.ok || /offline/i.test(r.output)) {
    await run(f.adbPath, ["disconnect", fireHost], 10000);
    r = await run(f.adbPath, ["connect", fireHost], 15000);
    steps.push(`reconnect: ${r.output || "ok"}`);
  }
  // Firestick DHCP IPs change; if the configured host refuses, fail over to
  // any other online ADB device rather than dropping the cast.
  if (!r.ok && !/already connected/i.test(r.output)) {
    const list = await run(f.adbPath, ["devices"], 5000).catch(() => ({ ok: false, output: "" }));
    const online = [...new Set(String(list.output || "").split(/\r?\n/)
      .map((l) => /^(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\s+device\b/.exec(l.trim())?.[1])
      .filter(Boolean))].filter((h) => h !== fireHost);
    for (const alt of online) {
      const altPkg = await choosePkg(alt);
      const a = await run(f.adbPath, adbFor(alt, buildLaunch(altPkg)), 15000);
      steps.push(`fallback ${alt} (${altPkg || "homestream"}): ${a.output || "ok"}`);
      if (a.ok || /Result type=/.test(a.output)) {
        r = a; activeHost = alt; mpvPkg = altPkg; launchArgs = buildLaunch(altPkg);
        break;
      }
    }
  }
  if (!r.ok && !/already connected/i.test(r.output)) {
    console.log(`[firetv] FAIL ${fireHost} player=${mpvPkg || "homestream"} url=${url} :: ${steps.join(" | ").slice(0, 400)}`);
    return { ok: false, output: steps.join("\n") };
  }

  r = await launch();
  steps.push(`launch: ${r.output || "ok"}`);
  // After a Pi reboot its adb daemon can keep a stale "already connected"
  // entry whose device is actually offline. Force a fresh handshake and retry
  // once — otherwise every Jarvis TV command fails until someone restarts the
  // Fire Stick by hand.
  if (/device offline|offline/i.test(r.output)) {
    await run(f.adbPath, ["disconnect", activeHost], 10000);
    const again = await run(f.adbPath, ["connect", activeHost], 15000);
    steps.push(`reconnect: ${again.output || "ok"}`);
    r = await launch();
    steps.push(`relaunch: ${r.output || "ok"}`);
  }
  const ok = r.ok || /Result type=/.test(r.output);
  console.log(`[firetv] ${ok ? "OK" : "FAIL"} ${activeHost} player=${mpvPkg || "homestream"} url=${url} :: ${steps.join(" | ").slice(0, 400)}`);
  return { ok, output: steps.join("\n") };
}

/** TOOL 7 — Mystery Roulette: pick a random title with optional smart filters. */
const ROULETTE_LINES = [
  "Rolling the cinematic dice… tonight's victim: {title}. You're welcome.",
  "The algorithm has spoken. {title}. No refunds.",
  "I consulted the cosmic remote. It chose {title}. Brace yourself.",
  "Random selection complete: {title}. Your evening is no longer yours.",
  "Destiny, via a very unofficial movie generator, says: {title}. Enjoy.",
  "I spun the wheel of questionable taste. It landed on {title}.",
  "Roulette result: {title}. I accept no responsibility for this choice.",
  "A highly sophisticated random number generator picked {title}. Science.",
  "Alright, we're watching {title}. Don't complain to me if you get bored.",
  "I picked {title}. Honestly, it's better than whatever you were gonna scroll past for twenty minutes.",
  "Roulette landed on {title}. Grab your snacks, I'm starting it.",
  "You let me choose, so you're getting {title}. You're welcome.",
  "Fine. {title}. I'm out of ideas too, apparently.",
  "The wheel of questionable decisions says {title}. Grab snacks.",
  "You're getting {title}. I don't make the rules, I just enforce them.",
  "Congratulations, you're watching {title}. I'm not responsible for your choices.",
  "Roulette picked {title}. It's that or you stare at the wall, your call.",
  "Alright, {title}. Grab your snacks, and don't ask me to change it.",
  "Fine, {title}. I'm out of ideas too, apparently.",
  "You're welcome. I'm very busy being amazing.",
  "Alright, {title}. Try not to fall asleep on me.",
];
function rouletteLine(title) {
  return ROULETTE_LINES[Math.floor(Math.random() * ROULETTE_LINES.length)].replace("{title}", title);
}

export async function toolMysteryRoulette({ genre = "", decade = "", type = "movie", source = "catalog" }, cfgArg = null) {
  const cfg = cfgArg || await jarvisConfig();
  const base = String(cfg.serverBase || "").replace(/\/$/, "");
  let pool = [];
  // Source "offline": your kept movies on the Pi (instant playback).
  if (/offline|kept|mine/i.test(String(source))) {
    try {
      const j = await (await fetch(`${base}/api/offline`)).json();
      pool = (j.movies || []).map((m) => ({ id: m.hash, name: m.title, year: m.year, streamUrl: m.streamUrl, offline: true }));
    } catch {}
  }
  // Otherwise pick from catalogs (Cinemeta / TMDB top).
  if (!pool.length) {
    const kind = /show|series|tv/i.test(String(type)) ? "series" : "movie";
    for (const addon of ["com.linvo.cinemeta", "tmdb-addon"]) {
      try {
        const u = `${base}/api/addons/catalog?a=${encodeURIComponent(addon)}&type=${kind}&cat=top`;
        const j = await (await fetch(u, { signal: AbortSignal.timeout(12000) })).json();
        pool = pool.concat((j.metas || []).map((m) => ({ id: m.id, name: m.name, year: m.year || "" })));
      } catch {}
    }
  }
  if (!pool.length) return { ok: false, error: "No titles available for roulette" };
  // Smart filters: decade (e.g. "90s", "2000s", "2018") and genre keyword.
  const wantYear = String(decade || "").match(/\b(?:19|20)\d{2}\b/)?.[0] ||
    String(decade || "").match(/\b(\d{2})s\b/i)?.[1];
  const gen = String(genre || "").toLowerCase().trim();
  let filtered = pool.filter((m) => {
    if (wantYear) {
      const y = String(m.year || "");
      const decadeMatch = wantYear.length === 2 && y.startsWith(wantYear.length === 2 ? (Number(wantYear) < 30 ? "20" : "19") + wantYear : y);
      if (!y.startsWith(wantYear) && !decadeMatch) return false;
    }
    if (gen && gen !== "any") {
      const hay = `${m.name || ""} ${(m.description || "")}`.toLowerCase();
      // Catalog metas may not carry genres — fall back to a soft keyword on
      // the title; if nothing matches, keep the pool rather than return empty.
      if (pool.some((x) => `${x.name || ""} ${(x.description || "")}`.toLowerCase().includes(gen)) &&
          !hay.includes(gen)) return false;
    }
    return true;
  });
  if (!filtered.length) filtered = pool;
  const pick = filtered[Math.floor(Math.random() * filtered.length)];
  if (pick.offline) {
    return { ok: true, title: pick.name, streamUrl: pick.streamUrl, engine: "offline", roulette: true, reply: rouletteLine(pick.name) };
  }
  // Resolve the random catalog pick through the normal chain (season/episode
  // not needed — roulette picks movies unless the user said "show").
  const resolved = await toolPlayMovie({ title: pick.name, type: /series|show/i.test(String(type)) ? "series" : "movie" }, cfg);
  if (!resolved?.ok) return { ok: false, error: `Roulette picked ${pick.name} but it couldn't be resolved` };
  return { ok: true, ...resolved, roulette: true, reply: rouletteLine(resolved.title) };
}

/** TOOL 6 — control Fire TV playback via ADB media key events. */
const FIRETV_KEYS = {
  play: 85, pause: 85, play_pause: 85,
  stop: 86, next: 87, previous: 88,
  rewind: 89, forward: 90,
  home: 3, back: 4,
  volume_up: 24, volume_down: 25, mute: 113,
};
export async function toolFireTVControl({ action = "", times = 1, device = "" }, cfgArg = null) {
  const cfg = cfgArg || await jarvisConfig();
  const f = cfg.firetv;
  const norm = String(action).toLowerCase().replace(/[\s-]+/g, "_");
  // Samsung TV volume doesn't respond to Android key events — use the
  // BroadLink IR codes when available, ADB only as a fallback.
  if (cfg.broadlink.enabled && ["volume_up", "volume_down", "mute"].includes(norm)) {
    const r = await toolTVVolume({ action: norm });
    return { ...r, action: norm, times: 1 };
  }
  const fireHost = firetvHost(cfg, device);
  if (!f.enabled || !fireHost) return { ok: false, error: "Fire TV ADB not configured" };
  const key = FIRETV_KEYS[norm];
  if (key === undefined) return { ok: false, error: `Unknown TV action "${action}" (play/pause, stop, next, previous, rewind, forward, home, back, volume_up, volume_down, mute)` };
  const n = Math.max(1, Math.min(10, Number(times) || 1));
  let r = await run(f.adbPath, ["connect", fireHost], 15000);
  if (!r.ok && !/already connected/i.test(r.output)) {
    await run(f.adbPath, ["disconnect", fireHost], 10000);
    r = await run(f.adbPath, ["connect", fireHost], 15000);
  }
  if (!r.ok && !/already connected/i.test(r.output)) return { ok: false, output: r.output };
  const outputs = [];
  // Media controls go straight to the player via an in-app broadcast —
  // Android media keys don't reliably reach LibVLC after a deep-link cast.
  // Navigation keys (home/back) and volume still use real key events.
  const direct = ["pause", "play", "play_pause", "stop", "rewind", "forward"].includes(action);
  for (let i = 0; i < n; i++) {
    const k = direct
      ? await run(f.adbPath, adbFor(fireHost, ["shell", "am", "broadcast", "-a", "com.homestream.tv.CONTROL", "--es", "action", action]), 8000)
      : await run(f.adbPath, adbFor(fireHost, ["shell", "input", "keyevent", String(key)]), 8000);
    outputs.push(k.output || (k.ok ? "ok" : "failed"));
  }
  return { ok: true, action, times: n, output: outputs.join("\n") || `sent ${action}` };
}

const FIRETV_APPS = {
  homestream: "com.homestream.tv",
  netflix: "com.netflix.ninja",
  youtube: "com.google.android.youtube.tv",
  plex: "com.plexapp.android",
  vlc: "org.videolan.vlc",
  hulu: "com.hulu.plus",
  disney: "com.disney.disneyplus",
  prime: "com.amazon.amazonvideo.livingroom",
};

/** TOOL — launch an app on the Fire TV via ADB. */
export async function toolFireTVApp({ app = "", device = "" }, cfgArg = null) {
  const cfg = cfgArg || await jarvisConfig();
  const f = cfg.firetv;
  const fireHost = firetvHost(cfg, device);
  if (!f.enabled || !fireHost) return { ok: false, error: "Fire TV ADB not configured" };
  const key = String(app).toLowerCase().replace(/[^a-z0-9]/g, "");
  const pkg = FIRETV_APPS[key] || (/^[a-zA-Z0-9.]+$/.test(String(app)) ? String(app) : null);
  if (!pkg) return { ok: false, error: `Unknown app "${app}" (homestream, netflix, youtube, plex, vlc, hulu, disney, prime)` };
  let r = await run(f.adbPath, ["connect", fireHost], 15000);
  if (!r.ok && !/already connected/i.test(r.output)) {
    await run(f.adbPath, ["disconnect", fireHost], 8000);
    r = await run(f.adbPath, ["connect", fireHost], 15000);
  }
  if (!r.ok && !/already connected/i.test(r.output)) return { ok: false, output: r.output };
  // monkey -p pkg 1 fails on Fire OS ("SYS_KEYS has no physical keys").
  // Resolve the LAUNCHER activity and start it directly with am start.
  const resolved = await run(f.adbPath,
    adbFor(fireHost, ["shell", "cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", pkg]), 10000);
  const component = String(resolved.output || "").split("\n")
    .map((l) => l.trim()).find((l) => l.startsWith(pkg) && l.includes("/"));
  let launch;
  if (component) {
    launch = await run(f.adbPath, adbFor(fireHost, ["shell", "am", "start", "-n", component]), 15000);
  } else {
    launch = await run(f.adbPath, adbFor(fireHost, ["shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"]), 15000);
  }
  const output = String(launch.output || "");
  const ok = launch.ok && !/aborted|exception|error type|no physical keys/i.test(output);
  return { ok, app, package: pkg, output: output || (ok ? "ok" : "failed") };
}

/** TOOL 4 — find an IPTV channel by name and return its stream URL. */
export async function toolPlayChannel({ name }, cfgArg = null) {
  const q = String(name || "").trim().slice(0, 80);
  if (!q) return { ok: false, error: "No channel name given" };
  const cfg = cfgArg || await jarvisConfig();
  const base = cfg.serverBase.replace(/\/$/, "");
  let data;
  try {
    data = await channelsFor(cfg);
  } catch (e) { return { ok: false, error: `Couldn't read channel list: ${String(e?.message || e).slice(0, 80)}` }; }
  const channels = data?.channels || [];
  if (!channels.length) return { ok: false, error: "No IPTV channels loaded — add a playlist first" };
  const needle = q.toLowerCase();
  // Exact-ish first, then substring, then token overlap.
  const exact = channels.find((c) => String(c.name || "").toLowerCase() === needle);
  const partial = channels.find((c) => String(c.name || "").toLowerCase().includes(needle));
  const words = needle.split(/\s+/).filter((w) => w.length > 2);
  const fuzzy = channels.find((c) => {
    const n = String(c.name || "").toLowerCase();
    return words.length > 0 && words.every((w) => n.includes(w));
  });
  const hit = exact || partial || fuzzy;
  if (!hit) return { ok: false, error: `Channel "${q}" not found (${channels.length} channels loaded)` };
  // /api/tv/play expects ?u=<raw url>; the index-based endpoint is
  // /api/iptv/m3u/play?index=N — it returns a proper HLS playlist and proxies
  // segments. Using /api/tv/play?index here returned 400 (no player).
  // raw=1 = continuous stream (no HLS segment gaps) so playback never "ends".
  const url = `${base}/api/iptv/m3u/play?raw=1&index=${channels.indexOf(hit)}`;
  return { ok: true, name: hit.name, group: hit.group || "", streamUrl: url, note: "Live TV — no buffering needed" };
}

/** TOOL 7 — find a sports channel for a TEAM ("Astros game", "Texans game")
 *  and return its IPTV stream. Team names rarely appear in channel names, so
 *  map the team to its league/regional network first, then search the list. */
const TEAM_NETWORKS = {
  astros: ["Space City Home Network", "MLB", "ESPN", "FOX Sports"],
  texans: ["NFL Network", "NFL Redzone", "ESPN", "FOX Sports", "CBS Sports"],
  yankees: ["YES Network", "MLB", "ESPN"],
  dodgers: ["SportsNet LA", "MLB", "ESPN"],
  cubs: ["Marquee Sports Network", "MLB", "ESPN"],
  redsox: ["NESN", "MLB", "ESPN"],
  lakers: ["SportsNet LA", "NBA TV", "ESPN"],
  warriors: ["NBC Sports Bay Area", "NBA TV", "ESPN"],
  cowboys: ["NFL Network", "FOX Sports", "ESPN"],
  chiefs: ["NFL Network", "CBS Sports", "ESPN"],
  eagles: ["NFL Network", "NBC Sports Philadelphia", "ESPN"],
  rockets: ["Space City Home Network", "NBA TV", "ESPN"],
  // Soccer — broadcasters for the most commonly asked-about clubs/leagues.
  manutd: ["beIN Sports", "ESPN", "FOX Sports", "NBC Sports"],
  mancity: ["beIN Sports", "ESPN", "FOX Sports", "NBC Sports"],
  liverpool: ["beIN Sports", "ESPN", "FOX Sports", "NBC Sports"],
  arsenal: ["beIN Sports", "ESPN", "FOX Sports", "NBC Sports"],
  chelsea: ["beIN Sports", "ESPN", "FOX Sports", "NBC Sports"],
  real_madrid: ["beIN Sports", "ESPN", "FOX Sports"],
  barcelona: ["beIN Sports", "ESPN", "FOX Sports"],
  bayern: ["beIN Sports", "ESPN", "FOX Sports"],
  psg: ["beIN Sports", "ESPN", "FOX Sports"],
  intermiami: ["beIN Sports", "ESPN", "FOX Sports"],
  soccer: ["beIN Sports", "ESPN FC", "FOX Soccer", "CBS Sports Golazo", "NBC Sports"],
  football: ["NFL Network", "ESPN", "FOX Sports", "CBS Sports"],
  baseball: ["MLB Network", "ESPN", "FOX Sports"],
  basketball: ["NBA TV", "ESPN", "FOX Sports"],
  wwe: ["WWE", "USA Network", "Peacock", "FOX Sports"],
  wrestling: ["WWE", "AEW", "TNT", "TBS", "USA Network"],
  raw: ["WWE Raw", "USA Network"],
  smackdown: ["WWE SmackDown", "FOX Sports"],
  nxt: ["WWE NXT", "USA Network"],
  aew: ["AEW", "TNT", "TBS"],
};
export async function toolPlayTeam({ team }, cfgArg = null) {
  const raw = String(team || "").trim().slice(0, 80);
  if (!raw) return { ok: false, error: "No team given" };
  const cfg = cfgArg || await jarvisConfig();
  const base = cfg.serverBase.replace(/\/$/, "");
  let data;
  try { data = await channelsFor(cfg); }
  catch (e) { return { ok: false, error: `Couldn't read channel list: ${String(e?.message || e).slice(0, 80)}` }; }
  const channels = data?.channels || [];
  if (!channels.length) return { ok: false, error: "No IPTV channels loaded — add a playlist first" };

  const lower = raw.toLowerCase();
  const teamWord = lower.replace(/\b(game|match|live|on tv|on the tv)\b/g, "").trim();
  // "man united" / "real madrid" etc → lookup keys with underscores.
  let mapKey = teamWord.replace(/\s+/g, "_");
  if (/man(chester)?\s*(united|utd)/.test(teamWord)) mapKey = "manutd";
  if (/inter\s*miami/.test(teamWord)) mapKey = "intermiami";
  const playable = (c) => !/24\/7|bakery|backup/i.test(c.name || "");
  const sportsish = (c) => /sport|nba|nfl|mlb|nhl|espn|fox sports|cbs sports|nbc sports|bein|space city|yes network|nba tv/i.test(`${c.name || ""} ${c.group || ""}`);
  const terms = TEAM_NETWORKS[mapKey] || TEAM_NETWORKS[teamWord] || [];
  const candidates = [];
  const add = (c) => { if (c && !candidates.includes(c)) candidates.push(c); };
  // Known teams: regional/league network first (Space City for the Rockets),
  // then scheduled event channels for that team ("... Rockets @ 08:30 PM").
  for (const term of terms) {
    channels.forEach((c) => {
      if (playable(c) && sportsish(c) && String(c.name || "").toLowerCase().includes(term.toLowerCase())) add(c);
    });
  }
  // Direct team-name sports channel (e.g. "MLB Seattle Mariners"), never a
  // 24/7 drama like "Summer of Rockets".
  channels.forEach((c) => {
    if (playable(c) && sportsish(c)
      && new RegExp(teamWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(c.name || "")) add(c);
  });
  // Generic sports fallback.
  if (/game|team|sport/i.test(raw)) {
    channels.forEach((c) => {
      if (/football|basketball|baseball|sports|soccer|hockey|nhl|golf|tennis|cricket|racing|motorsport|ufc|mma|olympic|wwe|aew|wrestling|raw|smackdown/i.test(`${c.group || ""} ${c.name || ""}`)
        && !/24\/7/i.test(c.name || "")) add(c);
    });
  }
  if (!candidates.length) return { ok: false, error: `No sports channel found for "${raw}"` };

  // Probe candidates in order and use the FIRST one actually serving video.
  // A regional network is often quiet between games; an event channel is only
  // live at its scheduled time. Checking avoids handing the player a dead feed.
  let hit = null;
  for (const c of candidates.slice(0, 10)) {
    const idx = channels.indexOf(c);
    try {
      const probe = await fetch(`${base}/api/iptv/hls?index=${idx}`, {
        headers: { Range: "bytes=0-0", "User-Agent": "HomeStream/1.0" },
        signal: AbortSignal.timeout(9000),
      });
      if (probe.ok) {
        const body = await probe.text();
        if (/#EXTINF/.test(body) && /seg\d+\.ts/.test(body)) { hit = c; break; }
      }
      try { await probe.body?.cancel(); } catch {}
    } catch {}
  }
  if (!hit) hit = candidates[0]; // all quiet — still give Missy's best guess
  // raw=1 = continuous MPEG-TS: no HLS segment gaps, so the player keeps going.
  const url = `${base}/api/iptv/m3u/play?raw=1&index=${channels.indexOf(hit)}`;
  return { ok: true, name: hit.name, group: hit.group || "", streamUrl: url,
    note: `${raw} — live sports${hit === candidates[0] ? " (best guess)" : ""}` };
}

/** TOOL 5 — list/search IPTV channels (top matches only, to stay small). */
export async function toolListChannels({ query = "" }, cfgArg = null) {
  const cfg = cfgArg || await jarvisConfig();
  const base = cfg.serverBase.replace(/\/$/, "");
  try {
    const data = await channelsFor(cfg);
    const channels = data?.channels || [];
    const q = String(query || "").toLowerCase().trim();
    const matches = (q ? channels.filter((c) => String(c.name || "").toLowerCase().includes(q)) : channels)
      .slice(0, 25).map((c) => c.name);
    return { ok: true, total: channels.length, count: matches.length, channels: matches };
  } catch (e) { return { ok: false, error: String(e?.message || e).slice(0, 80) }; }
}

/** TOOL — "find me something good": three real programmes airing right now,
 *  from the EXISTING EPG guide (same resolve logic as /api/tv/guide). No new
 *  backend, no invented data. */
export async function toolRadarPicks() {
  try {
    const epg = await readEpg();
    if (!epg.fetchedAt) return { ok: false, error: "No TV guide loaded yet" };
    const iptv = await readIptv();
    const now = Date.now();
    const live = [];
    for (const ch of (iptv.channels || [])) {
      const progs = resolveProgrammes(epg, ch);
      if (!progs) continue;
      const idx = progs.findIndex((p) => p[0] <= now && p[1] > now);
      if (idx < 0) continue;
      const p = progs[idx];
      if (!p[2]) continue;
      live.push({ name: ch.name, logo: ch.logo || "", group: ch.group || "",
                  url: ch.url, title: p[2], desc: p[3] || "", genre: p[4] || "",
                  end: p[1] });
    }
    if (!live.length) {
      const days = Math.floor((now - new Date(epg.fetchedAt).getTime()) / 86400000);
      return { ok: false, stale: days > 1, error: days > 1
        ? `The TV guide is ${days} days old — refresh it on the Live TV page first`
        : "Nothing is airing right now" };
    }
    live.sort((a, b) => a.end - b.end);
    const seen = new Set(), groups = new Set(), picks = [];
    for (let pass = 0; pass < 2 && picks.length < 3; pass++) {
      for (const c of live) {
        const key = c.title.toLowerCase();
        if (seen.has(key)) continue;
        if (pass === 0 && groups.has(c.group.toLowerCase())) continue;
        seen.add(key); groups.add(c.group.toLowerCase());
        picks.push({ title: c.title, channel: c.name, group: c.group, genre: c.genre,
                     logo: c.logo, url: c.url, desc: c.desc });
        if (picks.length >= 3) break;
      }
    }
    return { ok: true, count: picks.length, picks,
             reply: picks.map((p, i) => `${i + 1}) ${p.title} on ${p.channel}`).join(". ") };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 120) };
  }
}

/** TOOL — control the iPhone via the Missy phone agent (iphone-control MCP).
 *  Full action set, exact upstream schemas, screen confirmation (`then`),
 *  atomic `batch`, and spoken approval gate for irreversible actions. */
export async function toolPhone(args = {}, command = "", cfg = null) {
  const r = await executePhoneAction(args, {
    command,
    approve: args?.approve || cfg?.phoneApproval || "",
  });
  // `images` stays on the result for the multimodal loop in /api/jarvis;
  // that loop strips it before serializing tool-response JSON.
  return { ...r };
}

/** Tool declarations for Gemini function calling. */
export const JARVIS_TOOLS = [{
  functionDeclarations: [
    {
      name: "play_movie",
      description: "Search for a movie or TV show by title, then start streaming the best available source through HomeStream's torrent engine. Returns the stream URL and chosen title. Use this for 'play X', 'watch X', 'start X'.",
      parameters: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING", description: "The movie or show title to play" },
          type: { type: "STRING", enum: ["movie", "series"], description: "movie or series (default movie)" },
          season: { type: "INTEGER", description: "Season number for TV shows (e.g. 2 for S02)" },
          year: { type: "INTEGER", description: "Release year when the title is ambiguous (e.g. 2001 for Barbie in the Nutcracker)" },
          episode: { type: "INTEGER", description: "Episode number for TV shows (e.g. 5 for E05)" },
        },
        required: ["title"],
      },
    },
    {
      name: "projector_power",
      description: "Turn the mini projector on or off via the BroadLink IR blaster. Use for 'turn projector on/off', 'power on projector'. Tracks state — safe to repeat.",
      parameters: {
        type: "OBJECT",
        properties: { action: { type: "STRING", enum: ["on", "off"], description: "on or off" } },
        required: ["action"],
      },
    },
    {
      name: "projector_sync",
      description: "Record the projector's physical state without sending IR. Use ONLY when the user says the projector is already on/off (e.g. they used the remote or BroadLink app), to keep state tracking accurate.",
      parameters: {
        type: "OBJECT",
        properties: { action: { type: "STRING", enum: ["on", "off"], description: "the projector's current state" } },
        required: ["action"],
      },
    },
    {
      name: "tv_control",
      description: "Control the Samsung TV via BroadLink IR. Use for 'turn the Samsung TV on/off', 'Samsung TV volume up/down/mute', 'change Samsung TV input/source', 'channel up/down on the Samsung TV'. Note the blaster must be aimed at the TV.",
      parameters: {
        type: "OBJECT",
        properties: { action: { type: "STRING", enum: ["power", "volume_up", "volume_down", "mute", "source", "channel_up", "channel_down"], description: "power toggle, volume, source, or channel" } },
        required: ["action"],
      },
    },
    {
      name: "projector_cmd",
      description: "Send a command to the HomeStream APP on the projector (plays on the big screen). Use for 'play a movie/show/channel ON THE PROJECTOR' and 'pause/play/stop/rewind/forward THE PROJECTOR'. For play: pass the streamUrl from a play_movie/play_channel tool with action 'play'. For live TV by channel index use action 'channel' with index. For controls use action 'control' with value.",
      parameters: {
        type: "OBJECT",
        properties: {
          action: { type: "STRING", enum: ["play", "channel", "control"], description: "play stream URL, channel by index, or playback control" },
          url: { type: "STRING", description: "Stream URL for action=play (from a play tool)" },
          title: { type: "STRING", description: "Display title" },
          index: { type: "INTEGER", description: "Channel index for action=channel" },
          value: { type: "STRING", enum: ["pause", "play", "play_pause", "stop", "rewind", "forward"], description: "Control value for action=control" },
        },
        required: ["action"],
      },
    },
    {
      name: "tv_volume",
      description: "Control projector/TV volume (up/down/mute) via BroadLink IR. The blaster is aimed at the HY300 projector, so this controls its volume. Use for 'volume up', 'turn the volume down', 'mute'.",
      parameters: {
        type: "OBJECT",
        properties: { action: { type: "STRING", enum: ["volume_up", "volume_down", "mute"], description: "volume action" } },
        required: ["action"],
      },
    },
    {
      name: "play_team",
      description: "Find and return a LIVE SPORTS channel for a team: 'Astros game', 'Texans game', 'Arsenal game', 'soccer', 'baseball'. Use whenever the user asks for a team/game/sport, NOT play_channel.",
      parameters: {
        type: "OBJECT",
        properties: { team: { type: "STRING", description: "Team or sport name, e.g. Astros, Texans, Arsenal, soccer" } },
        required: ["team"],
      },
    },
    {
      name: "firetv_play",
      description: "Cast a SPECIFIC movie/channel stream to the Fire TV, ONLY after play_movie, play_channel or play_team returned a real streamUrl. Do NOT use for 'play/pause/resume the TV' — use firetv_control for that.",
      parameters: {
        type: "OBJECT",
        properties: {
          streamUrl: { type: "STRING", description: "The /api/torrent/stream URL to play" },
          title: { type: "STRING", description: "Display title" },
          device: { type: "STRING", description: "Which Fire TV: living room or bedroom" },
        },
        required: ["streamUrl"],
      },
    },
    {
      name: "mystery_roulette",
      description: "Mystery Roulette — randomly pick a movie/show and play it. Use for 'surprise me', 'roulette', 'pick something random', 'surprise me with a 90s comedy', 'roulette from my offline movies'. Optional filters: genre, decade/year, type, source (offline/catalog).",
      parameters: {
        type: "OBJECT",
        properties: {
          genre: { type: "STRING", description: "Genre filter, e.g. comedy, action, horror" },
          decade: { type: "STRING", description: "Decade/year filter, e.g. 90s, 2000s, 2018" },
          type: { type: "STRING", enum: ["movie", "series"], description: "movie or series" },
          source: { type: "STRING", description: "offline (kept movies) or catalog (default)" },
        },
      },
    },
    {
      name: "firetv_app",
      description: "Launch an app on the Fire TV Stick: Netflix, YouTube, HomeStream, Plex, VLC, Hulu, Disney+, Prime Video. Use for 'open Netflix on the Fire TV'.",
      parameters: {
        type: "OBJECT",
        properties: { app: { type: "STRING", description: "App name or Android package" }, device: { type: "STRING", description: "Which Fire TV: living room or bedroom" } },
        required: ["app"],
      },
    },
    {
      name: "firetv_control",
      description: "Control playback on the Fire TV with the remote: pause/play, stop, next, previous, rewind, forward, home, back, volume_up, volume_down, mute. Use for 'pause the TV', 'stop the movie on the Firestick', 'volume up on the TV'.",
      parameters: {
        type: "OBJECT",
        properties: {
          action: { type: "STRING", description: "play/pause, stop, next, previous, rewind, forward, home, back, volume_up, volume_down, mute" },
          times: { type: "INTEGER", description: "Repeat count, e.g. 3 for volume up x3" },
          device: { type: "STRING", description: "Which Fire TV: living room or bedroom" },
        },
        required: ["action"],
      },
    },
    {
      name: "play_channel",
      description: "Play a LIVE TV channel from the IPTV playlist by name. Use for 'play ESPN', 'switch to CNN', 'put on BBC'. Returns a live stream URL.",
      parameters: {
        type: "OBJECT",
        properties: { name: { type: "STRING", description: "Channel name, e.g. ESPN, CNN, BBC News" } },
        required: ["name"],
      },
    },
    {
      name: "list_channels",
      description: "List or search available IPTV channels. Use for 'what channels do we have', 'find sports channels'.",
      parameters: {
        type: "OBJECT",
        properties: { query: { type: "STRING", description: "Optional search term" } },
      },
    },
    {
      name: "radar_picks",
      description: "Recommend three real programmes CURRENTLY airing on live TV, from the existing TV guide. Use for 'find me something good', 'what should I watch on TV', 'Missy's picks'. Returns titles and channels only — no invented data.",
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "phone",
      description: "Control the real iPhone (iOS 27 native via iphone-control). Look first with screenshot or elements; prefer tap(text) over coordinates; add then:'elements' or then:'screenshot' to confirm the result in one call. Use batch(steps) for several predictable steps. Ask the user before anything that pays, deletes, sends or changes account/privacy settings — risky actions return needsApproval with a token instead of running.",
      parameters: {
        type: "OBJECT",
        properties: {
          action: { type: "STRING", enum: ["status", "screenshot", "elements", "wait_for", "list_apps", "launch_app", "quit_app", "open_url", "tap", "long_press", "swipe", "type", "press", "scroll_collect", "batch", "devices", "select_device"] },
          app: { type: "STRING", description: "App display name or bundle id for launch_app / quit_app" },
          text: { type: "STRING", description: "Element text to tap / type / wait_for / scroll_collect until" },
          url: { type: "STRING", description: "Full http(s) URL or URL scheme for open_url" },
          button: { type: "STRING", description: "home / volume_up / volume_down / lock for press" },
          x: { type: "NUMBER", description: "x coordinate in points for tap / long_press" },
          y: { type: "NUMBER", description: "y coordinate in points for tap / long_press" },
          direction: { type: "STRING", description: "up / down / left / right for swipe" },
          state: { type: "STRING", description: "appeared / disappeared for wait_for" },
          then: { type: "STRING", description: "none / elements / screenshot — return the settled screen after the action" },
          submit: { type: "BOOLEAN", description: "Press Return after typing (may send or submit — needs approval)" },
          secret: { type: "BOOLEAN", description: "Hide typed text from logs (passwords, codes)" },
          steps: { type: "ARRAY", description: "For batch: up to 10 {tool, ...params} objects using iphone_tap, iphone_tap_element, iphone_long_press, iphone_swipe, iphone_type_text, iphone_press_button, iphone_launch_app, iphone_terminate_app, iphone_open_url, iphone_wait_for, wait",
            items: { type: "OBJECT", properties: {
              tool: { type: "STRING" }, text: { type: "STRING" }, app: { type: "STRING" },
              url: { type: "STRING" }, button: { type: "STRING" }, x: { type: "NUMBER" },
              y: { type: "NUMBER" }, seconds: { type: "NUMBER" }, submit: { type: "BOOLEAN" },
            } } },
          device: { type: "STRING", description: "Device name, UDID or auto for select_device" },
        },
        required: ["action"],
      },
    },
  ],
}];

/** Gemini uses uppercase JSON-schema types ("OBJECT"/"STRING"); Ollama's
 *  OpenAI-compatible endpoint expects lowercase. Recursively normalize. */
function ollamaSchema(node) {
  if (Array.isArray(node)) return node.map(ollamaSchema);
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = k === "type" && typeof v === "string" ? v.toLowerCase() : ollamaSchema(v);
    }
    return out;
  }
  return node;
}

/** Compact tool definitions for CPU-only local models. The long Gemini
 *  descriptions add hundreds of prompt tokens to EVERY local request — on a
 *  Pi that is seconds per reply. Short names/descriptions keep tool calling
 *  accurate while cutting inference time. */
const LOCAL_TOOLS = [
  { name: "play_movie", description: "Play a movie or TV show. Use for play/watch/start.",
    properties: { title: "Title to play", season: "Season number", episode: "Episode number", year: "Release year for ambiguous titles" }, required: ["title"] },
  { name: "play_channel", description: "Play a live TV channel by name.",
    properties: { name: "Channel name" }, required: ["name"] },
  { name: "play_team", description: "Play a team/game/sport on live TV: Astros, Texans, Arsenal, soccer, baseball.",
    properties: { team: "Team or sport name" }, required: ["team"] },
  { name: "list_channels", description: "List or search TV channels.",
    properties: { query: "Search term" }, required: [] },
  { name: "radar_picks", description: "Three real programmes airing now from the TV guide. Use for 'find me something good' / 'what should I watch'.",
    properties: {}, required: [] },
  { name: "phone", description: "Control iPhone: status, screenshot, elements, wait_for, list_apps, launch_app(app), quit_app(app), open_url(url), tap(text or x,y), long_press(x,y), swipe(direction), type(text,submit), press(button), scroll_collect(until), batch(steps), devices, select_device(device). Use for 'on my phone'.",
    properties: { action: "action", app: "app name", text: "text", url: "url", button: "home/volume_up/volume_down/lock", direction: "up/down/left/right", x: "x points", y: "y points", then: "elements/screenshot", submit: "true to press Return", steps: "batch steps" }, required: ["action"] },
  { name: "firetv_play", description: "Cast a real stream URL to a Fire TV (device: living room or bedroom).",
    properties: { streamUrl: "Stream URL", title: "Title" }, required: ["streamUrl"] },
  { name: "mystery_roulette", description: "Randomly pick and play a movie/show. Filters: genre, decade, type, source (offline). Use for surprise me / roulette.",
    properties: { genre: "Genre", decade: "Decade/year", type: "movie/series", source: "offline or catalog" }, required: [] },
  { name: "firetv_app", description: "Open an app on Fire TV (netflix, youtube, homestream, plex, vlc, hulu, disney, prime).",
    properties: { app: "App name", device: "living room or bedroom" }, required: ["app"] },
  { name: "firetv_control", description: "Control what is ALREADY on Fire TV: play, pause, stop, next, previous, rewind, forward, home, back, volume. Use for 'play the TV', 'resume', 'pause the movie'.",
    properties: { action: "play/pause, stop, next, rewind, forward, home, back, volume_up, volume_down", times: "Repeat count", device: "living room or bedroom" }, required: ["action"] },
  { name: "projector_power", description: "Turn projector on or off. Tracks state — safe to repeat.",
    properties: { action: "on or off" }, required: ["action"] },
  { name: "projector_sync", description: "Record projector's physical state (no IR sent). Use when user says it's already on/off or used the app/remote.",
    properties: { action: "on or off" }, required: ["action"] },
  { name: "tv_control", description: "Samsung TV via BroadLink IR: power/volume_up/volume_down/mute/source/channel_up/channel_down. Blaster must be aimed at the TV.",
    properties: { action: "power/volume_up/volume_down/mute/source/channel_up/channel_down" }, required: ["action"] },
  { name: "projector_cmd", description: "Send play/control to the HomeStream APP ON THE PROJECTOR: action play(url,title), channel(index), control(value: pause/play/play_pause/stop/rewind/forward). Use for 'on the projector' play/control requests.",
    properties: { action: "play/channel/control", url: "stream URL", title: "title", index: "channel index", value: "control action" }, required: ["action"] },
  { name: "tv_volume", description: "Projector/TV volume via BroadLink IR: volume_up, volume_down, mute.",
    properties: { action: "volume_up, volume_down, mute" }, required: ["action"] },
];

/** Local Ollama client (OpenAI-compatible /v1/chat/completions with tools).
 *  Zero quota — used automatically when Gemini is rate-limited. */
/** Translate arbitrary text to a target language with NO tools. */
export async function ollamaTranslate(text, targetLang, base, model, timeoutMs = 6000) {
  const out = await ollamaText({
    base, model, timeoutMs,
    system: `Translate the following text to ${targetLang}. Output ONLY the translation, no explanation, no quotes. Keep it short and in the same casual tone.`,
    prompt: text,
  });
  return out || text;
}

/** Plain text generation with NO tools — used for Spanish→English command
 *  translation so all the English routing guards keep working. */
export async function ollamaText({ base, model, system, prompt, timeoutMs = 8000 }) {
  const r = await fetch(`${String(base).replace(/\/$/, "")}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, stream: false,
      messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
      options: { temperature: 0 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) return "";
  const j = await r.json();
  return String(j?.message?.content || "").trim();
}

/** Describe a phone screenshot with an optional local vision model (Ollama native API). */
export async function ollamaDescribeImage({ base, model, image, prompt = "Describe what is visible on this iPhone screen in 1-3 short sentences, focusing on labels, buttons and state.", timeoutMs = 25000 }) {
  if (!model || !image?.data) return "";
  const r = await fetch(`${String(base).replace(/\/$/, "")}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, stream: false,
      messages: [{ role: "user", content: prompt, images: [image.data] }],
      options: { temperature: 0 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) return "";
  const j = await r.json();
  return String(j?.message?.content || "").trim();
}

export async function ollamaChat({ base, model, messages, apiKey = "" }) {
  const tools = LOCAL_TOOLS.map((f) => ({
    type: "function",
    function: {
      name: f.name,
      description: f.description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(Object.entries(f.properties).map(([k, d]) => [k, { type: "string", description: d }])),
        required: f.required,
      },
    },
  }));
  // Granite 4.2, Qwen3 and lfm3 think by default, which multiplies token count
  // on a CPU-only Pi. Disable thinking and cap context for fast local tool calls.
  const options = /(granite|qwen3|lfm[23])/i.test(String(model || ""))
    ? { think: false, num_ctx: 2048 }
    : undefined;
  const res = await fetch(`${String(base).replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ model, messages, tools, tool_choice: "auto", ...(options ? { options } : {}) }),
    signal: AbortSignal.timeout(180000), // CPU-only local inference is slow
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const j = await res.json();
  const msg = j?.choices?.[0]?.message || {};
  return {
    text: msg.content || "",
    calls: (msg.tool_calls || []).map((t) => {
      const name = String(t.function?.name || "");
      let args = (() => { try { return JSON.parse(t.function?.arguments || "{}"); } catch { return {}; } })();
      // Small models nest args one level too deep, e.g. play_channel returns
      // {"channel":{"name":"ESPN"}} instead of {"name":"ESPN"}. Unwrap the
      // common shapes so the tool receives the flat arguments it expects.
      if (args && typeof args === "object" && !Array.isArray(args)) {
        const nest = args.arguments ?? args.args ?? args.params ?? args.input ??
          args.channel ?? args.title ?? args.name;
        if (nest && typeof nest === "object" && !Array.isArray(nest)) {
          const flat = { ...nest };
          // Preserve scalar keys like type/season/episode from the outer object.
          for (const k of ["type", "season", "episode", "action", "streamUrl"]) {
            if (args[k] !== undefined && flat[k] === undefined) flat[k] = args[k];
          }
          args = flat;
        } else if (typeof nest === "string" && name === "play_channel" && args.channel?.name === undefined) {
          args = { name: nest };
        }
      }
      return { name, args };
    }),
    rawMessage: msg,  // must be passed back verbatim in the next request
  };
}

/** Execute a Gemini function call by name. */
export async function runTool(name, args, cfg = null, command = "") {
  // A command that explicitly targets the projector must never fall through
  // to a Fire TV tool — small models routinely call firetv_control for
  // "pause the projector" and pause the wrong device. Playback goes through
  // the projector command channel instead.
  if (/\bprojector\b/i.test(String(command || "")) && /^firetv_/.test(name)) {
    // Volume on the projector still routes through firetv_control → BroadLink
    // IR, so let volume actions through; only block media/app controls.
    if (name === "firetv_control" && /volume|mute/i.test(String(args?.action || ""))) {
      // fall through to the real handler
    } else {
      return { ok: true, skipped: true, output: "skipped — command targets the projector, not Fire TV" };
    }
  }
  switch (name) {
    case "play_movie": return toolPlayMovie(args, cfg, command);
    case "projector_power": return toolProjector(args, cfg, command);
    case "projector_cmd": return toolProjectorCmd(args, cfg, command);
    case "projector_sync": return toolProjectorSync(args);
    case "tv_volume": return toolTVVolume(args);
    case "tv_control": return toolTVControl(args);
    case "firetv_play": return toolFireTV(args);
    case "firetv_control": return toolFireTVControl(args, cfg);
    case "firetv_app": return toolFireTVApp(args, cfg);
    case "mystery_roulette": return toolMysteryRoulette(args, cfg);
    case "play_channel": return toolPlayChannel(args, cfg);
    case "play_team": {
      // Small local models sometimes call play_team for a channel name ("ESPN").
      // If neither the argument nor the command mentions a sport/team, resolve it
      // as a live channel instead.
      const team = String(args?.team || "").trim();
      const sportsCue = /\b(astros|texans|arsenal|soccer|baseball|football|basketball|nba|nfl|mlb|nhl|game|match|team|vs|versus)\b/i;
      if (team && !sportsCue.test(`${team} ${String(command || "")}`)) {
        return toolPlayChannel({ name: team }, cfg);
      }
      return toolPlayTeam(args, cfg);
    }
    case "list_channels": return toolListChannels(args, cfg);
    case "radar_picks": return toolRadarPicks();
    case "phone": return toolPhone(args, command, cfg);
    default: return { ok: false, error: `Unknown tool ${name}` };
  }
}
