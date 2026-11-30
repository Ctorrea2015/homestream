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
const PLAYLIST_SEC = 20;   // keep ~5 segments
const running = new Map(); // index → { dir, proc, at }

async function getChannel(index) {
  let data = null;
  try { data = JSON.parse(await fs.readFile(path.join(process.cwd(), ".data", "iptv.json"), "utf8")); } catch {}
  return (data?.channels || [])[index];
}

function startSegmenter(index, url, ffmpeg) {
  const dir = path.join(os.tmpdir(), `hs-hls-${index}`);
  nodeFs.mkdirSync(dir, { recursive: true });
  // -re: read at realtime; copy video (no re-encode — H.264 already TV-safe),
  // cut into segments, rolling playlist.
  const args = [
    "-hide_banner", "-loglevel", "error", "-re",
    "-i", url,
    "-c", "copy", "-f", "hls",
    "-hls_time", String(SEG_SEC),
    "-hls_list_size", String(PLAYLIST_SEC / SEG_SEC),
    "-hls_flags", "delete_segments+append_list",
    "-hls_segment_filename", path.join(dir, "seg%05d.ts"),
    path.join(dir, "index.m3u8"),
  ];
  const proc = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  // Capture ffmpeg errors — it usually dies on a bad/unreachable provider URL,
  // and silent failures made channels show a black screen with no clue why.
  let errBuf = "";
  proc.stderr?.on("data", (d) => { errBuf = (errBuf + d.toString()).slice(-2000); });
  const entry = { dir, proc, at: Date.now(), err: () => errBuf };
  running.set(index, entry);
  proc.on("exit", (code) => {
    if (running.get(index) === entry) {
      console.error(`[hls] ffmpeg index=${index} exited code=${code}: ${errBuf.slice(-300)}`);
      running.delete(index);
    }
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

  const seg = sp.get("seg");
  if (seg) {
    // Only allow simple segment filenames we generated.
    if (!/^seg\d+\.ts$/.test(seg)) return NextResponse.json({ error: "Bad segment" }, { status: 400 });
    const e = running.get(index);
    if (!e) return NextResponse.json({ error: "No active stream" }, { status: 404 });
    try {
      // ffmpeg may not have written this segment yet when the player asks for
      // it — wait up to ~3s instead of instantly 404 (which caused black screen).
      let buf = null;
      for (let i = 0; i < 12; i++) {
        try { buf = await fs.readFile(path.join(e.dir, seg)); break; } catch {}
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!buf) return NextResponse.json({ error: "Segment not ready" }, { status: 404 });
      return new Response(buf, { headers: { "Content-Type": "video/mp2t", "Cache-Control": "no-store" } });
    } catch { return NextResponse.json({ error: "Segment not ready" }, { status: 404 }); }
  }

  const ch = await getChannel(index);
  if (!ch?.url) return NextResponse.json({ error: "Channel not found" }, { status: 404 });

  let e = running.get(index);
  const stalled = e && Date.now() - (e.lastSegAt || e.at) > 12_000;
  if (!e || e.proc.exitCode !== null || stalled) {
    // A segmenter that hasn't written a new segment in 12s is stuck (dead
    // provider URL / ffmpeg blocked). Kill it and restart cleanly. Otherwise
    // players wait forever on a playlist that never appears -> black screen.
    if (e) { try { e.proc.kill(); } catch {} running.delete(index); }
    const found = await findFfmpeg();
    const ffmpeg = typeof found === "string" ? found : found?.ffmpeg;
    if (!ffmpeg) return NextResponse.json({ error: "ffmpeg not available for HLS segmentation" }, { status: 502 });
    e = startSegmenter(index, ch.url, ffmpeg);
    console.log(`[hls] index=${index} ${stalled ? "restarted stalled segmenter" : "started segmenter"}`);
  }

  e.at = Date.now(); // a viewer is here — refresh idle timer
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
  return NextResponse.json({ error: "Stream not ready — provider may be down" }, { status: 504 });
}
