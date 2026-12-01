/**
 * Stream ledger — single source of truth for "which engine actually has this
 * torrent, with real bytes flowing, right now".
 *
 * The resolver verifies byte flow on one engine (Riptide / rqbit / qB) and
 * records it here. The stream route reads the ledger and connects DIRECTLY to
 * that engine's own stream URL — instead of independently re-trying the whole
 * engine chain (which re-registers the magnet, hits a 404 while qB creates the
 * sparse file, and hands playback to a different engine than the one verified).
 *
 * globalThis-backed so hot reloads / separate route module instances share it.
 * Entries are short-lived: a stale ledger is worse than no ledger.
 */
const g = globalThis;
if (!g.__hsStreamLedger) g.__hsStreamLedger = new Map(); // infoHash → entry

export const LEDGER_TTL = 5 * 60 * 1000; // 5 min — re-verify after that

/** Record a verified, byte-flowing stream. */
export function recordStream(infoHash, { engine, host, streamUrl, name, size }) {
  try {
    g.__hsStreamLedger.set(String(infoHash).toLowerCase(), {
      engine,
      host: host || null,
      streamUrl: streamUrl || null,
      name: name || "",
      size: size || 0,
      at: Date.now(),
    });
  } catch {}
}

/** Return a fresh entry, or null. qB entries have no engine stream URL and
 *  are not used for direct routing (qB is served via its disk path). */
export function getStream(infoHash) {
  try {
    const e = g.__hsStreamLedger.get(String(infoHash || "").toLowerCase());
    if (!e || Date.now() - e.at > LEDGER_TTL) {
      if (e) g.__hsStreamLedger.delete(String(infoHash).toLowerCase());
      return null;
    }
    return e;
  } catch { return null; }
}

/** Drop an entry (e.g. its stream URL 404'd — force the normal chain). */
export function clearStream(infoHash) {
  try { g.__hsStreamLedger.delete(String(infoHash || "").toLowerCase()); } catch {}
}
