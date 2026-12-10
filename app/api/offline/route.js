import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import { loadPinned, pinnedMeta } from "@/lib/pinnedMovies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/offline — movies kept on the Pi (pinned, fully downloaded). */
export async function GET(request) {
  const host = request.headers.get("host") || "localhost:3000";
  const proto = (request.headers.get("x-forwarded-proto") || "http").split(",")[0];
  const self = `${proto}://${host}`;
  await loadPinned();
  const meta = await pinnedMeta();
  let torrents = [];
  try {
    const j = await (await fetch("http://127.0.0.1:3031/torrents")).json();
    torrents = j.torrents || [];
  } catch {}
  const files = [];
  for (const t of torrents) {
    const hash = String(t.info_hash || "").toLowerCase();
    let st = null;
    try { st = await (await fetch(`http://127.0.0.1:3031/torrents/${hash}/stats`)).json(); } catch {}
    const got = Number(st?.snapshot?.fetched_bytes || 0);
    const speed = String(st?.download_speed?.human_readable || "0");
    if (!got || !/^0(\.0+)?\s*MiB\/s/.test(speed)) continue; // not finished
    const m = meta.find((x) => x.hash === hash) || {};
    files.push({
      hash,
      title: m.title || String(t.name || "Untitled").replace(/\.[a-z0-9]+$/i, ""),
      year: m.year || "",
      name: t.name || "",
      sizeMB: Math.round(got / 1048576),
      streamUrl: `${self}/api/torrent/stream?infoHash=${hash}&name=${encodeURIComponent(t.name || "")}`,
    });
  }
  return NextResponse.json({ ok: true, movies: files });
}
