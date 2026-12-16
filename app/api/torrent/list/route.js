import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/torrent/list — what the Pi is currently downloading/seeding.
 *  Merges Riptide (3031) and rqbit (3030) into one simple list for the app. */
export async function GET(request) {
  const host = request.headers.get("host") || "localhost:3000";
  const proto = (request.headers.get("x-forwarded-proto") || "http").split(",")[0];
  const self = `${proto}://${host}`;
  const items = new Map();

  for (const [engine, port] of [["riptide", 3031], ["rqbit", 3030]]) {
    let list = null;
    try { list = await (await fetch(`http://127.0.0.1:${port}/torrents`, { signal: AbortSignal.timeout(5000) })).json(); } catch {}
    for (const t of (list?.torrents || [])) {
      const hash = String(t.info_hash || "").toLowerCase();
      if (!hash) continue;
      let st = null;
      try { st = await (await fetch(`http://127.0.0.1:${port}/torrents/${hash}/stats`, { signal: AbortSignal.timeout(5000) })).json(); } catch {}
      const snap = st?.snapshot || {};
      const got = Number(snap.downloaded_and_checked_bytes ?? snap.fetched_bytes ?? 0);
      const checkedPieces = Number(snap.downloaded_and_checked_pieces || 0);
      const totalPieces = Number(t.total_pieces || 0);
      // Riptide often holds a stale duplicate with total_pieces=0 and no
      // stats. If we already have this hash, keep it unless the new entry has
      // real data (pieces/bytes) that the current one lacks.
      const prev = items.get(hash);
      if (prev) {
        const richer = (totalPieces > 0 || got > 0 || checkedPieces > 0) &&
                       !(prev._pieces > 0 || prev._got > 0 || prev._checked > 0);
        if (!richer) continue;
      }
      // rqbit's stats endpoint has no total_bytes field, and /torrents has no
      // size/progress. Derive total from piece size × total_pieces. Prefer
      // checked bytes/pieces, then fetched bytes/pieces, then 8 MiB (rqbit's
      // default) so a fresh torrent shows real size/progress before any piece
      // finishes verifying.
      let pieceSize = checkedPieces > 0 ? got / checkedPieces : 0;
      if (!pieceSize && checkedPieces > 0 && snap.fetched_bytes) pieceSize = Number(snap.fetched_bytes) / checkedPieces;
      if (!pieceSize) pieceSize = 8 * 1048576; // rqbit default piece size
      const total = Number(snap.total_bytes || 0) ||
                    Math.round(pieceSize * totalPieces) ||
                    Number(t.size || 0);
      const progress = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : Math.round(Number(t.progress || 0) * 100);
      const speed = String(st?.download_speed?.human_readable || "0 MiB/s");
      const peers = Number(snap.peer_stats?.live ?? 0);
      const name = String(t.name || "Untitled");
      items.set(hash, {
        hash,
        name,
        engine,
        progress,
        speed,
        peers,
        sizeMB: Math.round(total / 1048576),
        done: /^0(\.0+)?\s*MiB\/s/.test(speed) && progress >= 98,
        // internal hints for dedup — not sent to clients
        _pieces: totalPieces, _got: got, _checked: checkedPieces,
        streamUrl: `${self}/api/torrent/stream?infoHash=${hash}&name=${encodeURIComponent(name)}`,
      });
    }
  }
  const torrents = [...items.values()].map(({ _pieces, _got, _checked, ...t }) => t);
  return NextResponse.json({ ok: true, torrents });
}
