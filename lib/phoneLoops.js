import { buildPhoneCall, classifyPhoneRisk, executePhoneAction, PHONE_ACTIONS } from "./phoneAgent.js";
import { stopReelWatcher } from "./reelWatcher.js";

/**
 * Generic deterministic action loop on the phone (e.g. "repeat swipe up 5 times").
 * Safety: risky steps (pay/send/delete/submit) are refused, every call goes
 * through the daemon's MCP task so pause/takeover stops it, and loops are capped
 * on both cycles and total runtime.
 */
const MAX_CYCLES = 25;
const MAX_RUNTIME_MS = 5 * 60 * 1000;

const state = () => (globalThis.__hsPhoneLoop ||= {
  active: false, cycles: 0, repeat: 0, lastStep: "", error: "", startedAt: 0, controller: null,
});

export function loopStatus() {
  const s = state();
  return { active: s.active, cycles: s.cycles, repeat: s.repeat, lastStep: s.lastStep, error: s.error };
}

export function stopPhoneLoop() {
  const s = state();
  if (s.controller) s.controller.abort();
  s.active = false;
  s.controller = null;
  return { ok: true, ...loopStatus() };
}

export function startPhoneLoop({ steps, repeat = 5, intervalMs = 2000 } = {}) {
  const s = state();
  if (s.active) return { ok: false, error: "A phone loop is already running.", ...loopStatus() };
  if (!Array.isArray(steps) || !steps.length || steps.length > 10) {
    return { ok: false, error: "Loop needs 1–10 steps." };
  }
  const clean = [];
  for (const raw of steps) {
    const step = typeof raw === "string" ? { action: raw } : { ...(raw || {}) };
    const action = String(step.action || "").toLowerCase().replace(/[\s-]+/g, "_");
    if (!PHONE_ACTIONS.includes(action) || action === "batch" || action === "select_device") {
      return { ok: false, error: `Loop step "${action}" is not allowed.` };
    }
    const call = buildPhoneCall(action, step);
    if (call?.error) return { ok: false, error: call.error };
    if (classifyPhoneRisk(action, step, "action loop").risky) {
      return { ok: false, error: `Loop refused risky step "${action}" (pay/send/delete/submit).` };
    }
    clean.push(step);
  }
  const cycles = Math.min(Math.max(Number(repeat) || 5, 1), MAX_CYCLES);
  const controller = new AbortController();
  s.controller = controller;
  s.active = true;
  s.cycles = 0;
  s.repeat = cycles;
  s.lastStep = "";
  s.error = "";
  s.startedAt = Date.now();

  const sleep = (ms) => new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error("aborted")); };
    const timer = setTimeout(() => {
      controller.signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  (async () => {
    try {
      stopReelWatcher(); // only one autonomous loop at a time
      for (let c = 0; c < cycles && !controller.signal.aborted && Date.now() - s.startedAt < MAX_RUNTIME_MS; c++) {
        for (const step of clean) {
          if (controller.signal.aborted) break;
          s.lastStep = String(step.action);
          const r = await executePhoneAction(step, { command: "action loop" });
          if (!r.ok) throw new Error(r.error || `${step.action} failed`);
        }
        s.cycles = c + 1;
        if (c + 1 < cycles) await sleep(Math.max(250, Math.min(Number(intervalMs) || 2000, 30000)));
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        s.error = String(e?.message || e).slice(0, 160);
        console.log(`[phone-loop] stopped: ${s.error}`);
      }
    } finally {
      s.active = false;
      s.controller = null;
    }
  })();

  return { ok: true, ...loopStatus() };
}
