/**
 * Streaming prioritization policy for Riptide.
 *
 * Adapted from the pure, I/O-free policy in TorrentPlayer's
 * `torrentplayer-prioritize` crate (https://github.com/torrentplayer/torrentplayer,
 * Copyright TorrentPlayer Contributors, MIT OR Apache-2.0):
 *   - playhead bytes first, then bitrate-sized read-ahead, then container tail;
 *   - critical phase when the reader starts or jumps;
 *   - detection of seeks (jump beyond the reader window or backwards).
 *
 * No I/O, no qBittorrent specifics — unit-testable on its own.
 */
export const MIB = 1024 * 1024;

export const POLICY = {
  readAheadSecs: 30,           // ~30 s of buffer ahead (TorrentPlayer default)
  fallbackByteRate: 312_500,   // ~2.5 Mbps until measured
  minWindow: 8 * MIB,
  maxWindow: 512 * MIB,
  criticalBytes: 2 * MIB,      // exclusive critical phase on start/seek
  criticalSecs: 1.5,
  tailBytes: 2 * MIB,          // MP4 moov / MKV Cues at end of file
  seekJumpBytes: 8 * MIB,      // reader window; a jump past this is a seek
};

/** Classify an HTTP Range read against the previous read on the same file. */
export function classifyRead(prev, position, size = Infinity) {
  const pos = Math.max(0, Number(position) || 0);
  const prior = prev && Number.isFinite(prev.position) ? prev : null;
  if (!prior) {
    return { position: pos, isSeek: false, jumpBytes: 0, byteRate: POLICY.fallbackByteRate };
  }
  const jumpBytes = Math.abs(pos - prior.position);
  const isSeek = jumpBytes > POLICY.seekJumpBytes || pos < prior.position;
  const dt = Math.max(100, Date.now() - (prior.at || Date.now()));
  const delta = Math.max(0, pos - prior.position);
  const sample = delta > 0 ? (delta / dt) * 1000 : 0;
  // Time-weighted EWMA (~0.5 s), matching TorrentPlayer's RATE_TAU.
  const alpha = Math.min(1, dt / 500);
  const rate = sample > 0
    ? Math.round(prior.byteRate + alpha * (sample - prior.byteRate))
    : prior.byteRate;
  return { position: pos, isSeek, jumpBytes, byteRate: Math.max(65536, rate) };
}

/** Ordered byte-range anchors for a reader at `position` in a file of `size`. */
export function computePlan({ position, size, byteRate = POLICY.fallbackByteRate } = {}) {
  const rate = Math.max(1, Number(byteRate) || POLICY.fallbackByteRate);
  const len = Math.max(0, Number(size) || 0);
  const start = Math.min(Math.max(0, Number(position) || 0), len);
  const window = Math.min(POLICY.maxWindow, Math.max(POLICY.minWindow, Math.round(rate * POLICY.readAheadSecs)));
  const critical = Math.max(POLICY.criticalBytes, Math.round(rate * POLICY.criticalSecs));
  const headEnd = Math.min(len, start + critical);
  const anchors = [
    { from: start, to: headEnd, priority: 1, purpose: "playhead" },
    { from: headEnd, to: Math.min(len, start + window), priority: 2, purpose: "read-ahead" },
  ];
  const tailFrom = Math.max(start + window, len - POLICY.tailBytes);
  if (len > POLICY.tailBytes && tailFrom < len) {
    anchors.push({ from: tailFrom, to: len, priority: 3, purpose: "container-tail" });
  }
  return {
    anchors: anchors.filter((a) => a.to > a.from),
    window,
    criticalBytes: critical,
    criticalPhase: (headEnd - start) >= critical,
  };
}
