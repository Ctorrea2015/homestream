import { NextResponse } from "next/server";
import { executePhoneAction, phoneAgentStatus } from "@/lib/phoneAgent.js";
import { startReelWatcher, stopReelWatcher, watcherStatus } from "@/lib/reelWatcher.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const dataUrl = (images) => {
  const img = Array.isArray(images) && images[0];
  return img?.data ? `data:${img.mimeType || "image/jpeg"};base64,${img.data}` : null;
};

export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const action = String(body.action || "");

  if (action === "status") {
    return NextResponse.json({ ok: true, watcher: watcherStatus(), phone: phoneAgentStatus() });
  }
  if (action === "start_reels") return NextResponse.json({ ok: true, watcher: startReelWatcher() });
  if (action === "stop_reels") return NextResponse.json({ ok: true, watcher: stopReelWatcher() });

  const r = await executePhoneAction(body, {
    command: String(body.command || ""),
    approve: String(body.approve || ""),
  });
  const { images, ...safe } = r;
  let screenshot = dataUrl(images);
  if (!screenshot && r.ok && action !== "screenshot") {
    const shot = await executePhoneAction({ action: "screenshot" });
    screenshot = dataUrl(shot.images);
  }
  return NextResponse.json({ ...safe, screenshot, watcher: watcherStatus() });
}
