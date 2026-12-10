import { NextResponse } from "next/server";
import { pin, unpin } from "@/lib/pinnedMovies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/offline/keep { infoHash, title?, year?, remove? } */
export async function POST(request) {
  const b = await request.json().catch(() => ({}));
  const hash = String(b?.infoHash || "").toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hash)) return NextResponse.json({ error: "Provide a valid infoHash" }, { status: 400 });
  if (b.remove) {
    await unpin(hash);
    // Also delete the torrent + files from qB and Riptide so disk is reclaimed.
    const results = {};
    try {
      const r = await fetch(`http://127.0.0.1:8080/api/v2/torrents/delete`, {
        method: "POST",
        headers: { Cookie: b.cookie || "" },
        body: new URLSearchParams({ hashes: hash, deleteFiles: "true" }),
      });
      results.qb = r.status;
    } catch (e) { results.qb = String(e?.message || e).slice(0, 60); }
    try {
      await fetch(`http://127.0.0.1:3031/torrents/${hash}/delete`, { method: "POST" });
      results.riptide = "deleted";
    } catch (e) { results.riptide = String(e?.message || e).slice(0, 60); }
    return NextResponse.json({ ok: true, removed: true, results });
  }
  await pin(hash, { title: b.title, year: b.year });
  return NextResponse.json({ ok: true, pinned: true });
}
