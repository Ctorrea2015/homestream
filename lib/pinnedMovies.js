/**
 * Pinned ("keep for offline") movies. Hashes here are excluded from the idle
 * janitor and auto-cleanup, so their files stay on the Pi and play from disk
 * with 0 peers. Persisted to .data/pinned-movies.json.
 */
import fs from "node:fs/promises";
import path from "node:path";

const FILE = path.join(process.cwd(), ".data", "pinned-movies.json");
const g = globalThis;
if (!g.__hsPinnedMovies) g.__hsPinnedMovies = new Set();

export async function loadPinned() {
  try {
    const arr = JSON.parse(await fs.readFile(FILE, "utf8"));
    if (Array.isArray(arr)) g.__hsPinnedMovies = new Set(arr.map((h) => String(h).toLowerCase()));
  } catch {}
  return g.__hsPinnedMovies;
}

export function isPinned(hash) {
  return g.__hsPinnedMovies.has(String(hash || "").toLowerCase());
}

export async function pin(hash, meta = {}) {
  await loadPinned();
  g.__hsPinnedMovies.add(String(hash).toLowerCase());
  try {
    await fs.mkdir(path.dirname(FILE), { recursive: true });
    await fs.writeFile(FILE, JSON.stringify([...g.__hsPinnedMovies], null, 2));
  } catch {}
  // Optional server-side record of title/year for the Offline list.
  if (meta.title) {
    let list = [];
    try { list = JSON.parse(await fs.readFile(path.join(process.cwd(), ".data", "pinned-meta.json"), "utf8")); } catch {}
    const h = String(hash).toLowerCase();
    list = list.filter((x) => x.hash !== h);
    list.push({ hash: h, title: meta.title, year: meta.year || "", added: Date.now() });
    await fs.writeFile(path.join(process.cwd(), ".data", "pinned-meta.json"), JSON.stringify(list, null, 2)).catch(() => {});
  }
}

export async function unpin(hash) {
  await loadPinned();
  g.__hsPinnedMovies.delete(String(hash).toLowerCase());
  await fs.writeFile(FILE, JSON.stringify([...g.__hsPinnedMovies], null, 2)).catch(() => {});
  let list = [];
  try { list = JSON.parse(await fs.readFile(path.join(process.cwd(), ".data", "pinned-meta.json"), "utf8")); } catch {}
  await fs.writeFile(path.join(process.cwd(), ".data", "pinned-meta.json"),
    JSON.stringify(list.filter((x) => x.hash !== String(hash).toLowerCase()), null, 2)).catch(() => {});
}

export async function pinnedMeta() {
  try { return JSON.parse(await fs.readFile(path.join(process.cwd(), ".data", "pinned-meta.json"), "utf8")); }
  catch { return []; }
}
