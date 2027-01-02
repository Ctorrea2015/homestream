/**
 * Shared byte-streaming helpers for Riptide.
 *
 * qB writes full-size SPARSE files: metadata lands instantly, but unwritten
 * ranges read back as zeros. Serving those holes feeds players garbage bytes
 * (black screen / decode stall), so each chunk is re-read until it has real
 * data. Backpressure comes from Node's Readable.push()/pipe() contract — never
 * hand-roll res.write() loops around async waits (that hung on mid-file ranges).
 */
import fs from "node:fs/promises";
import { Readable } from "node:stream";

export const CHUNK = 256 * 1024;

/** Read [start, end] of `file` as a Readable, holding each chunk until qB has
 *  written real (non-zero) bytes for it, up to `waitMs`. Re-reads the file
 *  while waiting (a stale in-memory zero buffer would never fill). */
export async function realBytesStream(file, start, end, {
  waitMs = 40_000, pollMs = 250, chunkSize = CHUNK,
} = {}) {
  const fh = await fs.open(file, "r");
  let pos = start;
  let pumping = false;
  let stream;
  stream = new Readable({
    highWaterMark: chunkSize,
    read() { pump(); },
    destroy(err, cb) { fh.close().then(() => cb(err), () => cb(err)); },
  });

  async function pump() {
    if (pumping || stream.destroyed) return;
    pumping = true;
    try {
      while (pos <= end && !stream.destroyed) {
        const want = Math.min(chunkSize, end - pos + 1);
        const buf = Buffer.alloc(want);
        const deadline = Date.now() + waitMs;
        let bytesRead = 0;
        for (;;) {
          ({ bytesRead } = await fh.read(buf, 0, want, pos));
          if (bytesRead > 0 && buf.subarray(0, bytesRead).some((b) => b !== 0)) break;
          if (Date.now() >= deadline) break;
          await new Promise((r) => setTimeout(r, pollMs));
        }
        if (bytesRead <= 0 || stream.destroyed) break;
        pos += bytesRead;
        // Respect backpressure: stop until Node calls _read() again.
        if (!stream.push(buf.subarray(0, bytesRead))) return;
      }
      if (!stream.destroyed) stream.push(null);
    } catch (e) {
      stream.destroy(e);
    } finally {
      pumping = false;
    }
  }
  return stream;
}

/** Fetch an upstream stream with a timeout ONLY until headers arrive.
 *  AbortSignal.timeout() covers the whole response body too, which killed
 *  long-lived Range connections (players keep one open for the whole movie)
 *  30 s in. Clearing the timer once headers land lets the body run as long as
 *  the player needs. */
export async function openUpstream(target, req, headerTimeoutMs = 30_000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), headerTimeoutMs);
  try {
    return await fetch(target, {
      headers: req.headers.range ? { Range: req.headers.range } : {},
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Pipe an upstream Response body to res, cleaning up both sides on close. */
export function pipeUpstream(res, upstream) {
  if (!upstream.body) return res.end();
  const node = Readable.fromWeb(upstream.body);
  node.on("error", () => { try { res.destroy(); } catch {} });
  res.on("close", () => {
    if (res.writableEnded) return;
    try { node.destroy(); } catch {}
  });
  node.pipe(res);
}
