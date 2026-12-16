import { NextResponse } from "next/server";
import {
  enqueueProjectorCommand,
  getProjectorCommands,
  projectorCommandHead,
  clearProjectorCommands,
  touchProjectorHeartbeat,
} from "@/lib/projectorChannel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/projector/commands?since=<id> — app polls for new commands. */
export async function GET(request) {
  // Each app poll is a power-state heartbeat (the app only polls while on).
  // Only count polls from the projector app's User-Agent — diagnostic curls
  // must not make Missy think the projector is on.
  const ua = request.headers.get("user-agent") || "";
  if (/HomeStreamTV/i.test(ua)) await touchProjectorHeartbeat();
  const since = Number(request.nextUrl.searchParams.get("since") || 0);
  const commands = await getProjectorCommands(since);
  return NextResponse.json({ ok: true, commands, head: await projectorCommandHead() });
}

/** POST /api/projector/commands { action, url?, title?, index?, value? } */
export async function POST(request) {
  const b = await request.json().catch(() => ({}));
  const action = String(b?.action || "").toLowerCase();
  if (!["play", "channel", "control"].includes(action)) {
    return NextResponse.json({ error: "action must be play/channel/control" }, { status: 400 });
  }
  const cmd = { action };
  if (action === "play") {
    if (typeof b.url !== "string" || !/^https?:\/\//i.test(b.url)) {
      return NextResponse.json({ error: "play requires a valid http(s) url" }, { status: 400 });
    }
    cmd.url = b.url;
    cmd.title = String(b.title || "HomeStream");
  } else if (action === "channel") {
    const index = Number(b.index);
    if (!Number.isInteger(index) || index < 0) {
      return NextResponse.json({ error: "channel requires a non-negative integer index" }, { status: 400 });
    }
    cmd.index = index;
    cmd.title = String(b.title || "Live TV");
  } else {
    const value = String(b.value || "").toLowerCase();
    if (!["pause", "play", "play_pause", "stop", "rewind", "forward"].includes(value)) {
      return NextResponse.json({ error: "control value must be pause/play/play_pause/stop/rewind/forward" }, { status: 400 });
    }
    cmd.value = value;
  }
  const record = await enqueueProjectorCommand(cmd);
  return NextResponse.json({ ok: true, command: record });
}

/** DELETE /api/projector/commands — clear the queue. */
export async function DELETE() {
  await clearProjectorCommands();
  return NextResponse.json({ ok: true });
}
