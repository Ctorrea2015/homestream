import { phoneTool } from "./iphoneMcp.js";
import { buildDirectionalSwipe, rememberScreen } from "./phoneAgent.js";

/**
 * Auto-advance Reels: watch the phone screen and swipe up when the current
 * video stops moving. iOS exposes no "reel finished" event, so we detect a
 * frozen frame from two consecutive screenshots and have a max-dwell fallback
 * for looping/photo posts. Every call goes through the daemon's MCP task, so
 * pause / takeover / stop on the control page interrupts the loop immediately.
 */
const MAX_RUNTIME_MS = 10 * 60 * 1000;

const state = () => (globalThis.__hsReelWatcher ||= {
  active: false, swipes: 0, startedAt: 0, lastSwipeAt: 0, error: "", controller: null, loop: null,
});

export function watcherStatus() {
  const s = state();
  return { active: s.active, swipes: s.swipes, lastSwipeAt: s.lastSwipeAt, error: s.error };
}

export function stopReelWatcher() {
  const s = state();
  if (s.controller) s.controller.abort();
  s.active = false;
  s.controller = null;
  return { ok: true, ...watcherStatus() };
}

export function startReelWatcher({ maxSwipes = 50, maxDwellMs = 90000, idleMs = 1500, pollMs = 1200 } = {}) {
  const s = state();
  if (s.active) return { ok: false, error: "Reel watcher is already running.", ...watcherStatus() };

  const controller = new AbortController();
  s.controller = controller;
  s.active = true;
  s.swipes = 0;
  s.startedAt = Date.now();
  s.lastSwipeAt = 0;
  s.error = "";

  const sleep = (ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    controller.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  });

  s.loop = (async () => {
    try {
      while (!controller.signal.aborted && s.swipes < maxSwipes && Date.now() - s.startedAt < MAX_RUNTIME_MS) {
        const dwellStart = Date.now();
        let prev = "";
        let frozen = false;
        while (!controller.signal.aborted && Date.now() - dwellStart < maxDwellMs) {
          const shot = await phoneTool("iphone_screenshot", {});
          if (!shot.ok) throw new Error(shot.error || "screenshot failed");
          rememberScreen(shot);
          const frame = shot.images?.[0]?.data || shot.text || "";
          if (prev && frame && frame === prev) { frozen = true; break; }
          prev = frame;
          await sleep(idleMs);
        }
        if (controller.signal.aborted) break;
        const call = buildDirectionalSwipe("up");
        if (call?.error) throw new Error(call.error);
        const swipe = await phoneTool(call.tool, call.args);
        if (!swipe.ok) throw new Error(swipe.error || "swipe failed");
        rememberScreen(swipe);
        s.swipes++;
        s.lastSwipeAt = Date.now();
        console.log(`[reel-watcher] swiped #${s.swipes} (${frozen ? "frame frozen" : "max dwell"})`);
        await sleep(pollMs);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        s.error = String(e?.message || e).slice(0, 160);
        console.log(`[reel-watcher] stopped: ${s.error}`);
      }
    } finally {
      s.active = false;
      s.controller = null;
    }
  })();

  return { ok: true, ...watcherStatus() };
}
