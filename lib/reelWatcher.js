import { createHash } from "node:crypto";
import { phoneTool } from "./iphoneMcp.js";
import { buildDirectionalSwipe, rememberScreen } from "./phoneAgent.js";

/**
 * Auto-advance Reels: watch the phone screen and swipe up when the current
 * Reel finishes. Instagram auto-loops videos, so iOS shows no "ended" event
 * and often no frozen frame — we detect a loop by spotting a frame we already
 * saw earlier in this Reel, plus a frozen-frame check and a short dwell
 * fallback. Every call goes through the daemon's MCP task, so pause / takeover
 * / stop on the control page interrupts the loop immediately.
 */
const MAX_RUNTIME_MS = 10 * 60 * 1000;
const DEFAULT_DWELL_MS = 30000;

const state = () => (globalThis.__hsReelWatcher ||= {
  active: false, swipes: 0, startedAt: 0, lastSwipeAt: 0, lastReason: "", error: "", controller: null, loop: null,
});

export function watcherStatus() {
  const s = state();
  return {
    active: s.active, swipes: s.swipes, lastSwipeAt: s.lastSwipeAt,
    lastReason: s.lastReason, error: s.error,
  };
}

export function stopReelWatcher() {
  const s = state();
  if (s.controller) s.controller.abort();
  s.active = false;
  s.controller = null;
  return { ok: true, ...watcherStatus() };
}

function hashFrame(shot) {
  const data = shot?.images?.[0]?.data || shot?.text || "";
  return data ? createHash("sha256").update(data).digest("hex") : "";
}

export function startReelWatcher({
  maxSwipes = 50,
  maxDwellMs = Number(process.env.REEL_DWELL_MS) || DEFAULT_DWELL_MS,
  idleMs = 1200,
  pollMs = 2500, // let the next Reel load before watching it
} = {}) {
  const s = state();
  if (s.active) return { ok: false, error: "Reel watcher is already running.", ...watcherStatus() };

  const controller = new AbortController();
  s.controller = controller;
  s.active = true;
  s.swipes = 0;
  s.startedAt = Date.now();
  s.lastSwipeAt = 0;
  s.lastReason = "";
  s.error = "";

  const sleep = (ms) => new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error("aborted")); };
    const timer = setTimeout(() => {
      controller.signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  s.loop = (async () => {
    let region = null; // central crop: skips status bar, caption and bottom buttons
    try {
      while (!controller.signal.aborted && s.swipes < maxSwipes && Date.now() - s.startedAt < MAX_RUNTIME_MS) {
        const dwellStart = Date.now();
        const seen = new Map(); // frame hash -> first time seen in this Reel
        let prev = "";
        let unchanged = 0;
        let moving = 0; // changing frames observed — avoids treating a loading/static screen as a finished Reel
        let reason = "max dwell";
        let done = false;

        while (!controller.signal.aborted && Date.now() - dwellStart < maxDwellMs) {
          let shot = region ? await phoneTool("iphone_screenshot", region) : await phoneTool("iphone_screenshot", {});
          if (region && !shot.ok) { region = null; shot = await phoneTool("iphone_screenshot", {}); } // crop out of bounds on rotation
          if (!shot.ok) throw new Error(shot.error || "screenshot failed");
          rememberScreen(shot);
          if (!region) {
            const scr = globalThis.__hsPhoneScreen;
            if (scr?.width > 100 && scr?.height > 100) {
              region = {
                x: 0,
                y: Math.round(scr.height * 0.1),
                width: Math.round(scr.width),
                height: Math.round(scr.height * 0.72),
              };
            }
          }
          const frame = hashFrame(shot);
          if (frame) {
            if (prev && frame === prev) {
              unchanged++;
              if (unchanged >= 3 && moving >= 3) { reason = "frame frozen"; done = true; break; }
            } else {
              unchanged = 0;
              moving++;
            }
            const firstAt = seen.get(frame);
            if (firstAt && Date.now() - firstAt > 4000 && moving >= 3) {
              reason = "loop detected"; // same video frame came back = Instagram replayed the Reel
              done = true;
              break;
            }
            if (!firstAt) seen.set(frame, Date.now());
            if (seen.size > 40) seen.delete(seen.keys().next().value);
            prev = frame;
          }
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
        s.lastReason = reason;
        console.log(`[reel-watcher] swiped #${s.swipes} (${reason})`);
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
