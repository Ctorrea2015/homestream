import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import nodeFs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { findFfmpeg } from "@/lib/ffmpeg";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/iptv/hls?index=<n> — proper live HLS for a saved channel.
 * ffmpeg reads the (raw .ts or m3u8) provider stream and cuts real 4-second
 * segments + a rolling playlist. Strict players (Samsung TV) need this:
 * they won't play a fake playlist pointing at a never-ending TS stream.
 *
 * GET /api/iptv/hls?index=<n>&seg=<file> — serve a generated segment.
 */
const SEG_SEC = 4;
const PLAYLIST_SEC = 48;   // 12 segments: mobile/LTE needs more than 20s of buffer
const running = new Map(); // index → { dir, proc, at }

function hlsDir(index) { return path.join(os.tmpdir(), `hs-hls-${index}`); }

async function getChannel(index) {
  let data = null;
  try { data = JSON.parse(await fs.readFile(path.join(process.cwd(), ".data", "iptv.json"), "utf8")); } catch {}
  return (data?.channels || [])[index];
}

async function findFfmpegPath() {
  const found = await findFfmpeg();
  return typeof found === "string" ? found : found?.ffmpeg;
}

function startSegmenter(index, url, ffmpeg, port = "3000") {
  const dir = hlsDir(index);
  nodeFs.mkdirSync(dir, { recursive: true });
  // Feed ffmpeg through our own proxy, not the raw provider URL. Providers
  // commonly 302 to a signed CDN host; ffmpeg on the Pi often fails on that
  // redirect (or DNS) and produces no segments -> player stuck "connecting".
  // Node's fetch follows redirects reliably — /api/tv/probe uses this exact
  // pattern for the same reason ("ffmpeg never does DNS").
  const feed = `http://127.0.0.1:${port}/api/tv/play?u=${encodeURIComponent(url)}`;
  // -re: read at realtime; copy video (no re-encode — H.264 already TV-safe),
  // cut into segments, rolling playlist. append_list keeps MEDIA-SEQUENCE
  // increasing across ffmpeg restarts so the player never seeks back to seg0.
  const args = [
    "-hide_banner", "-loglevel", "error", "-re",
    // Reconnect on transient network drops (flaky provider streams)
    "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
    "-i", feed,
    "-c", "copy", "-f", "hls",
    "-hls_time", String(SEG_SEC),
    "-hls_list_size", String(PLAYLIST_SEC / SEG_SEC),
    "-hls_flags", "delete_segments+append_list",
    "-hls_segment_filename", path.join(dir, "seg%05d.ts"),
    path.join(dir, "index.m3u8"),
  ];
  const proc = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  // Capture ffmpeg errors — silent failures made channels show a black screen.
  let errBuf = "";
  proc.stderr?.on("data", (d) => { errBuf = (errBuf + d.toString()).slice(-2000); });
  const entry = { dir, proc, port, at: Date.now(), lastSegAt: Date.now(), startedAt: Date.now(), err: () => errBuf };
  running.set(index, entry);
  proc.on("exit", (code) => {
    if (running.get(index) !== entry) return;
    console.error(`[hls] ffmpeg index=${index} exited code=${code}: ${errBuf.slice(-300)}`);
    running.delete(index);
    // A provider drop must not stall the channel until the player next polls.
    // Restart in the background immediately (back off if the provider is down)
    // so the rolling playlist keeps advancing. Only while a viewer is active.
    if (Date.now() - entry.at > 10 * 60 * 1000) return;
    const diedFast = Date.now() - entry.startedAt < 10000;
    const delay = diedFast ? 15000 : 1500;
    const timer = setTimeout(async () => {
      if (running.has(index) || Date.now() - entry.at > 10 * 60 * 1000) return;
      const ff = await findFfmpegPath().catch(() => null);
      const ch = await getChannel(index);
      if (!ff || !ch?.url) return;
      startSegmenter(index, ch.url, ff, entry.port);
      console.log(`[hls] index=${index} auto-restarted segmenter after provider drop`);
    }, delay);
    timer.unref?.();
  });
  // Idle cap: kill only if NO viewer has fetched the playlist recently. The
  // playlist handler below refreshes entry.at on every request, so an active
  // 6+ hour stream stays alive; an abandoned one is reclaimed after 10 min.
  const idleCheck = () => {
    if (running.get(index) !== entry) return;
    if (Date.now() - entry.at > 10 * 60 * 1000) { try { proc.kill(); } catch {} running.delete(index); }
    else setTimeout(idleCheck, 10 * 60 * 1000).unref?.();
  };
  setTimeout(idleCheck, 10 * 60 * 1000).unref?.();
  return entry;
}

export async function GET(request) {
  try {
    return await hlsHandler(request);
  } catch (e) {
    console.error("[hls] exception:", String(e?.stack || e).slice(0, 300));
    return NextResponse.json({ error: `HLS error: ${String(e?.message || e).slice(0, 120)}` }, { status: 500 });
  }
}

async function hlsHandler(request) {
  const sp = new URL(request.url).searchParams;
  const index = Number(sp.get("index"));
  if (!Number.isInteger(index) || index < 0) return NextResponse.json({ error: "Provide a channel index" }, { status: 400 });

  const host = request.headers.get("host") || "localhost:3000";
  const proto = (request.headers.get("x-forwarded-proto") || "http").split(",")[0];
  const self = `${proto}://${host}`;
  const port = host.includes(":") ? host.split(":").pop() : "3000";

  const seg = sp.get("seg");
  if (seg) {
    // Only allow simple segment filenames we generated.
    if (!/^seg\d+\.ts$/.test(seg)) return NextResponse.json({ error: "Bad segment" }, { status: 400 });
    // Serve from the index's directory even while ffmpeg is restarting. The old
    // code 404'd whenever the running entry was briefly absent -> player stall.
    const dir = hlsDir(index);
    const e = running.get(index);
    if (e) e.at = Date.now(); // a segment fetch = an active viewer
    try {
      // ffmpeg may not have written this segment yet when the player asks for
      // it — wait up to ~3s instead of instantly 404 (which caused black screen).
      let buf = null;
      for (let i = 0; i < 12; i++) {
        try { buf = await fs.readFile(path.join(dir, seg)); break; } catch {}
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!buf) return NextResponse.json({ error: "Segment not ready" }, { status: 404 });
      return new Response(buf, { headers: { "Content-Type": "video/mp2t", "Cache-Control": "no-store" } });
    } catch { return NextResponse.json({ error: "Segment not ready" }, { status: 404 }); }
  }

  const ch = await getChannel(index);
  if (!ch?.url) return NextResponse.json({ error: "Channel not found" }, { status: 404 });

  let e = running.get(index);
  // Only start/restart when ffmpeg has actually exited. A segmenter that is
  // still running but slow (long keyframe gaps) must NOT be killed — restarting
  // resets the playlist to seg00000 and AVPlayer loses its place -> freeze.
  if (!e || e.proc.exitCode !== null) {
    const ffmpeg = await findFfmpegPath().catch(() => null);
    if (!ffmpeg) return NextResponse.json({ error: "ffmpeg not available for HLS segmentation" }, { status: 502 });
    e = startSegmenter(index, ch.url, ffmpeg, port);
    console.log(`[hls] index=${index} started segmenter`);
  }

  e.at = Date.now(); // a viewer is here — refresh idle timer
  // Restart ONLY when ffmpeg has genuinely stopped writing segments. Using a
  // client-poll timestamp here killed HEALTHY segmenters whenever the player
  // went quiet for a minute — the next playlist request then reset the stream
  // and playback died. Check the actual segment files' mtime instead.
  let lastWrite = 0;
  try {
    for (const f of await fs.readdir(e.dir)) {
      if (!/^seg\d+\.ts$/.test(f)) continue;
      const st = await fs.stat(path.join(e.dir, f));
      if (st.mtimeMs > lastWrite) lastWrite = st.mtimeMs;
    }
  } catch {}
  if (lastWrite && Date.now() - lastWrite > 60 * 1000) {
    console.log(`[hls] segmenter stalled (${index}) — restarting`);
    try { e.proc.kill(); } catch {}
    running.delete(index);
    const ffmpeg = await findFfmpegPath().catch(() => null);
    if (!ffmpeg) return NextResponse.json({ error: "ffmpeg not available" }, { status: 502 });
    e = startSegmenter(index, ch.url, ffmpeg, port);
    e.at = Date.now();
  }
  // Wait briefly for the first segments to be written (8s, then fail fast).
  for (let i = 0; i < 16; i++) {
    try {
      const list = await fs.readFile(path.join(e.dir, "index.m3u8"), "utf8");
      if (/#EXTINF/.test(list)) {
        // Track progress so a stalled segmenter (running but no new segments)
        // can be detected and restarted on the next request.
        const segs = list.split(/\r?\n/).filter((l) => /^seg\d+\.ts$/.test(l.trim()));
        const top = segs.length ? Number(/seg(\d+)/.exec(segs[segs.length - 1].trim())?.[1] || 0) : 0;
        if (top > (e.lastSeg || 0)) { e.lastSeg = top; e.lastSegAt = Date.now(); }
        // Rewrite absolute/relative segment lines → our own endpoint.
        // ffmpeg's TARGETDURATION can be smaller than a real segment (keyframe
        // gaps make segments vary, e.g. 5.1s > declared 5s). AVPlayer rejects
        // such streams -> black screen. Recompute from the actual durations.
        let rewrittenLines = list.split(/\r?\n/).map((line) => {
          const t = line.trim();
          if (!t || t.startsWith("#")) return t;
          return `${self}/api/iptv/hls?index=${index}&seg=${encodeURIComponent(path.basename(t.replace(/^.*\//, "")))}`;
        });
        const durNums = rewrittenLines
          .filter((l) => /^#EXTINF:/.test(l))
          .map((l) => parseFloat(l.slice(8)) || 0);
        if (durNums.length) {
          const maxDur = Math.ceil(Math.max(...durNums));
          rewrittenLines = rewrittenLines.map((l) =>
            /^#EXT-X-TARGETDURATION:/.test(l) ? `#EXT-X-TARGETDURATION:${maxDur}` : l);
        }
        return new Response(rewrittenLines.join("\n"), { headers: { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" } });
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error(`[hls] index=${index} stream not ready after 8s — ffmpeg: ${(e.err?.() || "").slice(-200)}`);
  // Include ffmpeg's own stderr tail — "provider may be down" alone hid
  // redirect/DNS/auth failures and made this undebuggable from the client.
  const ffErr = String(e?.err?.() || "").slice(-500);
  return NextResponse.json({ error: "Stream not ready — provider may be down", ffmpeg: ffErr || "no ffmpeg output" }, { status: 504 });
}
