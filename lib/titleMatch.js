/** Pure title-overlap check used by /api/torrent/resolve to reject mislabeled
 *  addon results (e.g. an unrelated "Kung Fu" torrent returned for a movie). */
const STOP = new Set([
  "the", "a", "an", "of", "and", "in", "to", "for", "on", "at", "by", "with",
  "from", "part", "movie", "film", "the", "its", "his", "her", "my", "your",
]);

export function titleTokens(s) {
  return new Set(
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP.has(w)),
  );
}

/** True if a candidate torrent title shares a meaningful word with the IMDb title. */
export function matchesTitle(metaName, candidateTitle) {
  const want = titleTokens(metaName);
  if (!want.size) return true;
  const got = titleTokens(candidateTitle);
  for (const w of want) if (got.has(w)) return true;
  return false;
}
