import { NextResponse } from "next/server";
import {
  readProgress, writeProgress, defaultProfileId, itemsForProfile, MAX_ITEMS,
} from "@/lib/progress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIN_POSITION = 15;  // less than this counted as "not started"
const FINISHED_PCT = 0.96;

const pickProfile = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 64) : defaultProfileId());
const titleKey = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// GET /api/progress                → recent partial views for this profile's Continue Watching row
// GET /api/progress?id=<itemId>    → one item (for the player to resume)
export async function GET(request) {
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  const title = params.get("title");
  const profile = await pickProfile(params.get("profile"));
  const data = await readProgress();
  const items = itemsForProfile(data, profile);
  if (id) {
    // Different devices use different stream ids (URL on web, IMDb id on
    // iPhone), so fall back to title to resume the same movie across devices.
    const hit = items.find((x) => x.id === id)
      || (title ? items.find((x) => titleKey(x.title) === titleKey(title)) : null)
      || null;
    return NextResponse.json({ item: hit });
  }
  const recent = items
    .filter((x) => x.position >= MIN_POSITION && x.duration > 60 && x.position / x.duration < FINISHED_PCT)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, MAX_ITEMS);
  return NextResponse.json({ items: recent });
}

// POST /api/progress { id, title, poster, type, position, duration, profile } — save position
export async function POST(request) {
  const body = await request.json().catch(() => null);
  if (!body?.id || !isFinite(body.position)) {
    return NextResponse.json({ error: "Provide id + position" }, { status: 400 });
  }
  const profile = await pickProfile(body.profile);
  const data = await readProgress();
  const items = itemsForProfile(data, profile);
  const item = {
    id: String(body.id),
    title: String(body.title || "").slice(0, 120),
    poster: String(body.poster || ""),
    type: String(body.type || "movie").slice(0, 20),
    position: Math.round(Number(body.position)),
    duration: Math.round(Number(body.duration) || 0),
    updatedAt: new Date().toISOString(),
  };
  const key = titleKey(item.title);
  data.byProfile[profile] = [
    item,
    ...items.filter((x) => x.id !== item.id && (!key || titleKey(x.title) !== key)),
  ].slice(0, MAX_ITEMS);
  await writeProgress(data);
  return NextResponse.json({ ok: true });
}

// DELETE /api/progress { id, profile } — finished (or removed from the row)
export async function DELETE(request) {
  const body = await request.json().catch(() => ({}));
  if (!body?.id) return NextResponse.json({ error: "Provide id" }, { status: 400 });
  const profile = await pickProfile(body.profile);
  const data = await readProgress();
  const items = itemsForProfile(data, profile);
  data.byProfile[profile] = items.filter((x) => x.id !== body.id);
  await writeProgress(data);
  return NextResponse.json({ ok: true });
}
