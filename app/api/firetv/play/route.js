import { NextResponse } from "next/server";
import { jarvisConfig, toolFireTV } from "@/lib/jarvis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Cast a resolved stream URL to a named Fire TV (e.g. "bedroom", "living room"). */
export async function POST(request) {
  const b = await request.json().catch(() => ({}));
  const cfg = await jarvisConfig();
  const result = await toolFireTV({
    streamUrl: String(b.streamUrl || ""),
    title: String(b.title || ""),
    device: String(b.device || ""),
    player: String(b.player || ""),
  }, cfg);
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
}
