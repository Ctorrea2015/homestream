import { NextResponse } from "next/server";
import { readVod, fetchSeriesInfo, movieUrl, episodeUrl } from "@/lib/vod.js";
import { readIptv } from "@/lib/iptv.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Loose title matching for hero previews: Cinemeta names often include a year
 *  or subtitle the provider omits ("Harry Potter" vs "Harry Potter and the..."). */
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const tokens = (s) => new Set(norm(s).split(" ").filter(Boolean));

function scoreMatch(a, b) {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.max(1, Math.min(ta.size, tb.size));
}

/** GET /api/preview?type=movie|series&title=...&year=...
 *  Returns a short, muted preview stream URL from the connected IPTV/VOD
 *  provider for the given catalog title, or 404 when there's no match. */
export async function GET(request) {
  const sp = new URL(request.url).searchParams;
  const type = sp.get("type") === "series" ? "series" : "movie";
  const title = sp.get("title") || "";
  const year = sp.get("year") || "";
  if (!title.trim()) return NextResponse.json({ error: "Missing title" }, { status: 400 });

  const vod = await readVod();
  const pool = type === "series" ? vod.series : vod.movies;
  const target = norm(title);

  let best = null;
  let bestScore = 0;
  for (const entry of pool) {
    const name = norm(entry.title);
    let score = scoreMatch(title, entry.title);
    if (name === target) score = 1;
    else if (name.includes(target) || target.includes(name)) score = Math.max(score, 0.9);
    if (year && String(entry.year || "").includes(year)) score += 0.05;
    if (score > bestScore) { bestScore = score; best = entry; }
  }
  if (!best || bestScore < 0.6) {
    return NextResponse.json({ error: "No provider match" }, { status: 404 });
  }

  try {
    const iptv = await readIptv();
    const source = (iptv.sources || []).find((s) => s.kind === "xtream" && s.key === best.prov);
    if (!source) return NextResponse.json({ error: "Provider offline" }, { status: 404 });

    let url = "";
    if (type === "movie") {
      url = best.url || movieUrl(source.host, source.username, source.password, best.id, best.container || "mp4");
    } else {
      const info = await fetchSeriesInfo(source.key, best.id);
      const season = (info.seasons || []).find((s) => (s.episodes || []).length > 0);
      const ep = season?.episodes?.[0];
      if (ep) url = episodeUrl(info.host, info.username, info.password, ep.id, ep.container || "mkv");
    }
    if (!url) return NextResponse.json({ error: "No playable preview" }, { status: 404 });
    return NextResponse.json(
      { url, title: best.title, match: bestScore },
      { headers: { "Cache-Control": "private, max-age=3600" } },
    );
  } catch {
    return NextResponse.json({ error: "Preview unavailable" }, { status: 502 });
  }
}
