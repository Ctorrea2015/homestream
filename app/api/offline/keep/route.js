import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pin, unpin } from "@/lib/pinnedMovies";
import { qbDeleteTorrent } from "@/lib/qbittorrent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/offline/keep { infoHash, title?, year?, remove? } */
export async function POST(request) {
  const b = await request.json().catch(() => ({}));
  const hash = String(b?.infoHash || "").toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hash)) return NextResponse.json({ error: "Provide a valid infoHash" }, { status: 400 });
  const removing = b.remove === true || b.remove === "1" || b.remove === 1;
  if (removing) {
    await unpin(hash);
    // Also delete the torrent + files from qB and Riptide so disk is reclaimed.
    const results = {};
    results.qb = await qbDeleteTorrent(hash);
    try {
      await fetch(`http://127.0.0.1:3031/torrents/${hash}/delete`, { method: "POST" });
      results.riptide = "deleted";
    } catch (e) { results.riptide = String(e?.message || e).slice(0, 60); }

    // Belt-and-suspenders: delete the actual files/folders on disk from the
    // known torrent roots, in case an engine's delete only removed the task.
    const roots = [
      path.join(os.homedir(), "Downloads"),
      path.join(os.homedir(), "homestream", ".data", "uploads"),
      "/tmp/webtorrent",
    ];
    let removedFiles = 0;
    for (const root of roots) {
      try {
        for (const e of await fs.readdir(root, { withFileTypes: true })) {
          // Match filenames containing the infoHash OR the movie's title from
          // the request (qB often names the folder after the torrent).
          const match = e.name.toLowerCase().includes(hash) ||
            (b.name && e.name.toLowerCase().includes(String(b.name).toLowerCase().slice(0, 12)));
          if (match) {
            await fs.rm(path.join(root, e.name), { recursive: true, force: true });
            removedFiles++;
          }
        }
      } catch {}
    }
    results.filesRemoved = removedFiles;
    return NextResponse.json({ ok: true, removed: true, results });
  }
  await pin(hash, { title: b.title, year: b.year });
  return NextResponse.json({ ok: true, pinned: true });
}
