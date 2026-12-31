import { NextResponse } from "next/server";
import {
  readProfiles, writeProfiles, sanitizeProfile, AVATAR_PRESETS, MAX_PROFILES,
} from "@/lib/profiles";
import { deleteProfileProgress } from "@/lib/progress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const data = await readProfiles();
  return NextResponse.json({
    ...data,
    presets: AVATAR_PRESETS,
    maxProfiles: MAX_PROFILES,
  });
}

export async function POST(request) {
  const body = await request.json().catch(() => null);
  const data = await readProfiles();
  if (data.profiles.length >= MAX_PROFILES) {
    return NextResponse.json({ error: `You can have up to ${MAX_PROFILES} profiles` }, { status: 400 });
  }
  let profile;
  try {
    profile = sanitizeProfile(body);
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
  if (data.profiles.some((p) => p.name.toLowerCase() === profile.name.toLowerCase())) {
    return NextResponse.json({ error: "A profile with that name already exists" }, { status: 400 });
  }
  data.profiles.push(profile);
  if (body?.default) data.defaultProfileId = profile.id;
  await writeProfiles(data);
  return NextResponse.json({ ok: true, profile, ...data });
}

export async function PUT(request) {
  const body = await request.json().catch(() => null);
  if (!body?.id) return NextResponse.json({ error: "Provide profile id" }, { status: 400 });
  const data = await readProfiles();
  const idx = data.profiles.findIndex((p) => p.id === body.id);
  if (idx < 0) return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  let profile;
  try {
    profile = sanitizeProfile(body, data.profiles[idx]);
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
  if (data.profiles.some((p, i) => i !== idx && p.name.toLowerCase() === profile.name.toLowerCase())) {
    return NextResponse.json({ error: "A profile with that name already exists" }, { status: 400 });
  }
  data.profiles[idx] = profile;
  if (body.default) data.defaultProfileId = profile.id;
  await writeProfiles(data);
  return NextResponse.json({ ok: true, profile, ...data });
}

export async function DELETE(request) {
  const body = await request.json().catch(() => ({}));
  if (!body?.id) return NextResponse.json({ error: "Provide profile id" }, { status: 400 });
  const data = await readProfiles();
  if (data.profiles.length <= 1) {
    return NextResponse.json({ error: "Keep at least one profile" }, { status: 400 });
  }
  const next = data.profiles.filter((p) => p.id !== body.id);
  if (next.length === data.profiles.length) {
    return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  }
  if (data.defaultProfileId === body.id) data.defaultProfileId = next[0].id;
  data.profiles = next;
  await writeProfiles(data);
  await deleteProfileProgress(body.id).catch(() => {});
  return NextResponse.json({ ok: true, ...data });
}
