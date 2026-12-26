import { NextResponse } from "next/server";
import { executePhoneAction, phoneAgentStatus } from "@/lib/phoneAgent.js";
import { startReelWatcher, stopReelWatcher, watcherStatus } from "@/lib/reelWatcher.js";
import { startPhoneLoop, stopPhoneLoop, loopStatus } from "@/lib/phoneLoops.js";

const prepared = () => (globalThis.__hsPhonePrepared ||= { active: false, at: 0, detail: "" });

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
    return NextResponse.json({ ok: true, watcher: watcherStatus(), loop: loopStatus(), phone: phoneAgentStatus(), prepared: prepared() });
  }
  if (action === "start_reels") { stopPhoneLoop(); return NextResponse.json({ ok: true, watcher: startReelWatcher(), loop: loopStatus() }); }
  if (action === "stop_reels") return NextResponse.json({ ok: true, watcher: stopReelWatcher(), loop: loopStatus() });
  if (action === "start_loop") {
    const started = startPhoneLoop({ steps: body.steps, repeat: body.repeat, intervalMs: body.intervalMs });
    return NextResponse.json({ ...started, watcher: watcherStatus(), loop: loopStatus() });
  }
  if (action === "stop_loop") {
    stopPhoneLoop();
    return NextResponse.json({ ok: true, loop: loopStatus(), watcher: watcherStatus(), output: "Loop stopped." });
  }

  // "Prepare and wait" (MuseDive-style readiness handshake): verify the daemon
  // is ready and the screen is unlocked/visible before handing over to Missy.
  if (action === "prepare") {
    stopReelWatcher(); stopPhoneLoop();
    const st = await executePhoneAction({ action: "status" }, { command: "prepare phone" });
    const shot = st.ok ? await executePhoneAction({ action: "screenshot" }, { command: "prepare phone" }) : { ok: false };
    const ready = !!(st.ok && shot.ok);
    const p = prepared();
    p.active = ready;
    p.at = Date.now();
    p.detail = ready ? `Waiting for instructions — ${st.output || "phone ready"}` : (st.error || shot.error || "Phone not ready");
    return NextResponse.json({
      ok: ready, ready, prepared: p, watcher: watcherStatus(), loop: loopStatus(),
      output: p.detail, error: ready ? undefined : p.detail,
      screenshot: dataUrl(shot.images),
    });
  }
  if (action === "clear_wait" || action === "stop") {
    stopReelWatcher(); stopPhoneLoop();
    const p = prepared();
    p.active = false;
    p.detail = "";
    return NextResponse.json({ ok: true, prepared: p, watcher: watcherStatus(), loop: loopStatus(), output: "Stopped. Missy is waiting." });
  }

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
  return NextResponse.json({ ...safe, screenshot, watcher: watcherStatus(), loop: loopStatus() });
}
