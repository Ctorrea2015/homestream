import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { phoneBridgeInfo, phoneTool } from "./iphoneMcp.js";

/**
 * Smarter phone agent layer for Missy.
 *
 * Upstream `iphone-control` exposes 18 MCP tools. This module turns them into a
 * small, voice-friendly action set, adds exact schema validation (including the
 * `app` argument that upstream requires), remembers screen size for directional
 * swipes, compiles simple spoken multi-step commands into one `iphone_batch`,
 * and gates irreversible actions behind a spoken approval token.
 */

const BATCH_MAX_STEPS = 10; // conservative subset of upstream's 20
const APPROVAL_TTL = 5 * 60 * 1000;
const MAX_APPROVALS = 10;

const BATCH_TOOLS = new Set([
  "iphone_tap", "iphone_tap_element", "iphone_long_press", "iphone_swipe",
  "iphone_type_text", "iphone_press_button", "iphone_launch_app",
  "iphone_terminate_app", "iphone_open_url", "iphone_wait_for", "wait",
]);

const READ_ONLY_ACTIONS = new Set([
  "status", "screenshot", "elements", "wait_for", "list_apps", "devices",
]);

const SENSITIVE_RE =
  /\b(pay|payment|purchase|buy|order|checkout|transfer|venmo|zelle|send|text|message|reply|email|delete|remove|erase|wipe|post|tweet|publish|call|password|passcode|privacy|account)\b/i;

export const PHONE_ACTIONS = [
  "status", "screenshot", "elements", "wait_for", "list_apps", "launch_app",
  "quit_app", "open_url", "tap", "long_press", "swipe", "type", "press",
  "scroll_collect", "batch", "devices", "select_device",
];

// Approvals are persisted so a Next.js restart doesn't drop a pending token.
const APPROVALS_FILE = () => process.env.IPHONE_CONTROL_APPROVALS_FILE ||
  path.join(process.cwd(), ".data", "phone-approvals.json");

function loadApprovals() {
  const m = new Map();
  try {
    const entries = JSON.parse(fs.readFileSync(APPROVALS_FILE(), "utf8"));
    const now = Date.now();
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (e?.token && e?.fingerprint && now - e.at <= APPROVAL_TTL && !e.used) {
          m.set(String(e.token).toUpperCase(), e);
        }
      }
    }
  } catch {}
  return m;
}

function saveApprovals() {
  try {
    const file = APPROVALS_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const entries = [...approvals().entries()].map(([token, e]) => ({ token, ...e }));
    fs.writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    console.error(`[phone-agent] could not persist approvals: ${String(e?.message || e)}`);
  }
}

const approvals = () => (globalThis.__hsPhoneApprovals ||= loadApprovals());
const screenCache = () => (globalThis.__hsPhoneScreen ||= { width: 430, height: 932 });

function num(v) { return typeof v === "number" && Number.isFinite(v) ? v : null; }
function str(v) { return typeof v === "string" ? v.trim() : ""; }
function clean(v) { return str(v).replace(/[.?!,;:]+$/, "").trim(); }

/** Upstream `then` option: confirm the screen after an action in the same call. */
function thenArgs(args) {
  const out = {};
  if (args?.then === "elements" || args?.then === "screenshot") out.then = args.then;
  if (out.then === "screenshot" && Array.isArray(args?.then_region) && args.then_region.length === 4) {
    out.then_region = args.then_region.slice(0, 4).map(Number);
  }
  if (out.then === "elements" && str(args?.then_filter)) out.then_filter = str(args.then_filter);
  return out;
}

/** Validate a single step intended for `iphone_batch`. */
export function sanitizeBatchStep(step) {
  if (!step || typeof step !== "object") return null;
  const tool = str(step.tool);
  if (!BATCH_TOOLS.has(tool)) return null;
  if (tool === "wait") {
    const seconds = num(step.seconds);
    return seconds !== null && seconds > 0 && seconds <= 5 ? { tool, seconds } : null;
  }
  const out = { tool };
  switch (tool) {
    case "iphone_launch_app":
    case "iphone_terminate_app": {
      const app = str(step.app || step.name);
      if (!app) return null;
      out.app = app;
      break;
    }
    case "iphone_open_url": {
      const url = str(step.url);
      if (!/^https?:\/\/|^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return null;
      out.url = url;
      break;
    }
    case "iphone_tap": {
      const x = num(step.x), y = num(step.y);
      if (x === null || y === null || x < 0 || y < 0) return null;
      out.x = x; out.y = y;
      if (num(step.count) >= 1 && num(step.count) <= 10) out.count = num(step.count);
      break;
    }
    case "iphone_tap_element": {
      const text = str(step.text);
      if (!text && !str(step.kind) && !str(step.id)) return null;
      if (text) out.text = text;
      if (str(step.kind)) out.kind = str(step.kind);
      if (str(step.id)) out.id = str(step.id);
      break;
    }
    case "iphone_long_press":
    case "iphone_swipe":
    case "iphone_press_button":
    case "iphone_type_text":
    case "iphone_wait_for":
      return { ...step, tool }; // daemon validates these strictly
    default:
      return null;
  }
  return out;
}

/** Translate one friendly phone action into an exact upstream MCP call. */
export function buildPhoneCall(action, args = {}) {
  const a = String(action || "").toLowerCase().replace(/[\s-]+/g, "_");
  const then = thenArgs(args);
  switch (a) {
    case "status": return { tool: "iphone_status", args: {} };
    case "screenshot": case "screen": {
      const x = num(args.x), y = num(args.y), width = num(args.width), height = num(args.height);
      const out = {};
      if ([x, y, width, height].every((v) => v !== null)) Object.assign(out, { x, y, width, height });
      return { tool: "iphone_screenshot", args: out };
    }
    case "elements": case "ui": case "list_elements": {
      const out = {};
      if (str(args.filter)) out.filter = str(args.filter);
      if (num(args.limit) > 0) out.limit = Math.min(num(args.limit), 150);
      return { tool: "iphone_list_elements", args: out };
    }
    case "wait_for": case "wait": {
      const out = {};
      if (str(args.text)) out.text = str(args.text);
      for (const k of ["kind", "id", "match", "state"]) if (str(args[k])) out[k] = str(args[k]);
      if (num(args.timeout) > 0) out.timeout = Math.min(num(args.timeout), 30);
      if (!Object.keys(out).length) return { error: "wait_for needs text, kind or id" };
      return { tool: "iphone_wait_for", args: out };
    }
    case "list_apps": case "apps":
      return { tool: "iphone_list_apps", args: args.include_system === true ? { include_system: true } : {} };
    case "launch_app": case "open_app": {
      // Upstream schema uses `app`, NOT `name` (fixed from the original bridge).
      const app = clean(args.app || args.name || args.text || "");
      if (!app) return { error: "launch_app needs an app name or bundle id" };
      return { tool: "iphone_launch_app", args: { app, ...then } };
    }
    case "quit_app": case "close_app": {
      const app = clean(args.app || args.name || args.text || "");
      if (!app) return { error: "quit_app needs an app name or bundle id" };
      return { tool: "iphone_terminate_app", args: { app, ...then } };
    }
    case "open_url": {
      const url = str(args.url);
      if (!/^https?:\/\/|^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return { error: "open_url needs a full http(s) URL or URL scheme" };
      return { tool: "iphone_open_url", args: { url, ...then } };
    }
    case "tap": case "tap_text": case "tap_element": {
      const x = num(args.x), y = num(args.y);
      if (x !== null && y !== null && x >= 0 && y >= 0) {
        const out = { x, y };
        if (num(args.count) >= 1 && num(args.count) <= 10) out.count = num(args.count);
        return { tool: "iphone_tap", args: { ...out, ...then } };
      }
      const text = clean(args.text || "");
      if (!text && !str(args.kind) && !str(args.id)) return { error: "tap needs text or x/y coordinates" };
      const out = {};
      if (text) out.text = text;
      for (const k of ["kind", "id", "match", "scroll", "max_scrolls"]) if (args[k] !== undefined) out[k] = args[k];
      if (num(args.index) >= 0) out.index = num(args.index);
      return { tool: "iphone_tap_element", args: { ...out, ...then } };
    }
    case "long_press": {
      const x = num(args.x), y = num(args.y);
      if (x === null || y === null || x < 0 || y < 0) return { error: "long_press needs x/y coordinates" };
      const out = { x, y };
      if (num(args.seconds) > 0) out.seconds = Math.min(num(args.seconds), 10);
      return { tool: "iphone_long_press", args: { ...out, ...then } };
    }
    case "swipe": {
      const out = {};
      for (const k of ["from_x", "from_y", "to_x", "to_y"]) {
        const v = num(args[k]);
        if (v === null || v < 0) return { error: `swipe needs numeric ${k}` };
        out[k] = v;
      }
      if (num(args.seconds) > 0) out.seconds = Math.min(num(args.seconds), 10);
      if (num(args.hold) > 0) out.hold = Math.min(num(args.hold), 10);
      return { tool: "iphone_swipe", args: { ...out, ...then } };
    }
    case "type": case "type_text": {
      const text = typeof args.text === "string" ? args.text : "";
      if (!text) return { error: "type needs text" };
      return { tool: "iphone_type_text", args: {
        text,
        ...(args.replace === true ? { replace: true } : {}),
        ...(args.submit === true ? { submit: true } : {}),
        ...(args.secret === true ? { secret: true } : {}),
        ...then,
      } };
    }
    case "press": case "button": {
      const button = str(args.button || args.text || "").toLowerCase().replace(/\s+/g, "_");
      if (!["home", "volume_up", "volume_down", "lock"].includes(button)) {
        return { error: "press needs home / volume_up / volume_down / lock" };
      }
      return { tool: "iphone_press_button", args: { button, ...then } };
    }
    case "scroll_collect": {
      const out = {};
      for (const k of ["scroll", "until", "filter", "limit", "max_scrolls", "x"]) {
        if (args[k] !== undefined) out[k] = args[k];
      }
      return { tool: "iphone_scroll_collect", args: out };
    }
    case "batch": {
      const raw = Array.isArray(args.steps) ? args.steps : [];
      if (!raw.length) return { error: "batch needs a non-empty steps array" };
      if (raw.length > BATCH_MAX_STEPS) return { error: `batch allows at most ${BATCH_MAX_STEPS} steps` };
      const steps = raw.map(sanitizeBatchStep);
      if (steps.some((s) => !s)) return { error: "batch has an invalid or disallowed step" };
      const out = { steps };
      if (then.then) out.then = then.then;
      if (args.reuse_elements === true) out.reuse_elements = true;
      if (args.one_gesture === true && steps.every((s) => s.tool === "iphone_tap")) out.one_gesture = true;
      return { tool: "iphone_batch", args: out };
    }
    case "devices": case "list_devices":
      return { tool: "iphone_list_devices", args: args.links === true ? { links: true } : {} };
    case "select_device": {
      const device = clean(args.device || args.text || "");
      if (!device) return { error: "select_device needs a device name, UDID or 'auto'" };
      return { tool: "iphone_select_device", args: { device } };
    }
    default: return { error: `Unknown phone action "${action}"` };
  }
}

/** Remember the controlled phone's screen size so "swipe up" works without coordinates. */
export function rememberScreen(result) {
  const s = result?.structured;
  let width = num(s?.width) ?? num(s?.screen?.width);
  let height = num(s?.height) ?? num(s?.screen?.height);
  if ((!width || !height) && typeof s?.screen_size === "string") {
    const m = /(\d{2,4})\s*[x×]\s*(\d{2,4})/.exec(s.screen_size);
    if (m) { width = Number(m[1]); height = Number(m[2]); }
  }
  if ((!width || !height) && typeof result?.text === "string") {
    const m = /(\d{2,4})\s*[x×]\s*(\d{2,4})/.exec(result.text);
    if (m) { width = Number(m[1]); height = Number(m[2]); }
  }
  if (width && height && width > 100 && height > 100) {
    Object.assign(screenCache(), { width, height });
  }
}

/** Turn "swipe up/down/left/right on my phone" into a real iphone_swipe call. */
export function buildDirectionalSwipe(direction, args = {}) {
  const { width, height } = screenCache();
  const d = String(direction || "").toLowerCase();
  let from = { from_x: Math.round(width / 2), from_y: Math.round(height * 0.75) };
  let to = { to_x: Math.round(width / 2), to_y: Math.round(height * 0.3) };
  if (d === "down") { from.from_y = Math.round(height * 0.3); to.to_y = Math.round(height * 0.75); }
  else if (d === "left") { from = { from_x: Math.round(width * 0.8), from_y: Math.round(height / 2) }; to = { to_x: Math.round(width * 0.2), to_y: Math.round(height / 2) }; }
  else if (d === "right") { from = { from_x: Math.round(width * 0.2), from_y: Math.round(height / 2) }; to = { to_x: Math.round(width * 0.8), to_y: Math.round(height / 2) }; }
  else if (d !== "up") return { error: "swipe direction must be up / down / left / right" };
  return buildPhoneCall("swipe", { ...from, ...to, ...args });
}

/** Risk classification — mirrors upstream's own guidance: ask before paying,
 *  deleting, sending, or changing account/privacy settings. */
export function classifyPhoneRisk(action, args = {}, command = "") {
  const a = String(action || "").toLowerCase();
  if (READ_ONLY_ACTIONS.has(a) || a === "select_device") return { risky: false };
  const steps = Array.isArray(args?.steps) ? args.steps : [];
  const batchText = steps.map((s) => `${s?.tool || ""} ${s?.text || ""} ${s?.app || ""} ${s?.url || ""}`).join(" ");
  const batchSubmit = steps.some((s) => s?.tool === "iphone_type_text" && s.submit === true);
  const raw = `${command || ""} ${args?.text || ""} ${args?.url || ""} ${batchText}`;
  const sensitiveWord = SENSITIVE_RE.exec(raw)?.[0] || "";
  if (sensitiveWord || (a === "type" && args?.submit === true) || batchSubmit) {
    const why = sensitiveWord
      ? `mentions "${sensitiveWord}"`
      : "will press Return (which can send or submit)";
    const summary = `Phone action "${a}" ${why}`
      + (args?.text ? `: "${String(args.text).slice(0, 80)}"` : "");
    return { risky: true, reason: why, summary };
  }
  return { risky: false };
}

function fingerprint(call) { return JSON.stringify(call); }

function pruneApprovals() {
  const m = approvals();
  const now = Date.now();
  let changed = false;
  for (const [token, entry] of m) {
    if (now - entry.at > APPROVAL_TTL || entry.used) { m.delete(token); changed = true; }
  }
  while (m.size > MAX_APPROVALS) { m.delete(m.keys().next().value); changed = true; }
  return changed;
}

/** Create (or reuse) a 4-character approval token for a specific action. */
export function createApproval(call, summary, meta = {}) {
  if (pruneApprovals()) saveApprovals();
  const fp = fingerprint(call);
  const m = approvals();
  for (const [token, entry] of m) {
    if (entry.fingerprint === fp && !entry.used) return { token, summary: entry.summary, meta: entry.meta };
  }
  const token = randomBytes(2).toString("hex").toUpperCase();
  m.set(token, { fingerprint: fp, summary, at: Date.now(), used: false, meta });
  saveApprovals();
  return { token, summary, meta };
}

export function getApproval(token) {
  if (pruneApprovals()) saveApprovals();
  return approvals().get(str(token).toUpperCase()) || null;
}

export function consumeApproval(token, call) {
  if (pruneApprovals()) saveApprovals();
  const m = approvals();
  const t = str(token).toUpperCase();
  const entry = m.get(t);
  if (!entry || entry.fingerprint !== fingerprint(call) || Date.now() - entry.at > APPROVAL_TTL) return false;
  m.delete(t);
  saveApprovals();
  return true;
}

export function denyApproval(token) {
  const ok = approvals().delete(str(token).toUpperCase());
  if (ok) saveApprovals();
  return ok;
}

export function pendingApprovals() {
  if (pruneApprovals()) saveApprovals();
  return [...approvals().entries()].map(([token, e]) => ({ token, summary: e.summary }));
}

function cleanLabel(s) { return str(s).replace(/[.?!,;:]+$/, "").trim(); }

const PHONE_COMPOUND = /\b(and\s+then|after\s+that|,\s*then\s+)\b/i;

/** Map a simple spoken phone command to one phone-agent action.
 *  Returns null for anything ambiguous or compound so the model can handle it. */
export function phoneActionFromCommand(command) {
  const cmd = String(command || "");
  const raw = cmd.toLowerCase();
  const body = cleanLabel(
    cmd.replace(/^\s*(?:hey\s+|ok\s+)?(?:missy|jarvis)\s*[,:]?\s*/i, "")
      .replace(/\s+(?:on|in|to)\s+(?:my|the)\s+(?:iphone|phone|apple\s*phone)\b/gi, "")
      .replace(/\b(?:my|the)\s+(?:iphone|phone)\b/gi, "")
  );
  const lower = body.toLowerCase();
  if (PHONE_COMPOUND.test(cmd)) return null;

  if (/\b(screenshot|capture (?:the )?screen|picture of (?:the |my )?screen|take a picture)\b/.test(lower)) return { action: "screenshot" };
  if (/\bwhat(?:'s| is)\s+on\s+(?:my|the)\s+(?:iphone|phone)\b/.test(raw) ||
      /\b(what(?:'s| is)?\s+(?:on\s+)?(?:the\s+)?screen|read (?:the )?screen|what(?:'s| is) (?:open|running)|what app is open|show me (?:the )?(?:screen|elements))\b/.test(lower)) {
    return { action: "elements" };
  }
  if (/\b(phone status|is my phone (?:connected|ready)|phone online)\b/.test(raw)) return { action: "status" };
  if (/\b(list|which|what)\s+.*\bapps\b|\bapps\b.*\b(installed|list)\b/.test(lower)) return { action: "list_apps" };
  if (/\b(list|show)\s+(?:my\s+|connected\s+)?devices\b|\bwhich\s+(?:iphone|phone|device)\b/.test(raw)) return { action: "devices" };
  if (/\block\s+(?:my\s+)?(?:iphone|phone)\b/.test(raw)) return { action: "press", button: "lock" };

  // URL schemes / web links before generic "open <app>".
  let m = /^(?:open|go to)\s+(https?:\/\/\S+|[a-z][a-z0-9+.-]*:\/\/\S+)$/i.exec(body);
  if (m) return { action: "open_url", url: m[1] };

  m = /^(?:open|launch|start)\s+(.+)$/i.exec(body);
  if (m) return { action: "launch_app", app: cleanLabel(m[1]) };

  m = /^(?:close|quit|force[- ]?quit|exit)\s+(.+)$/i.exec(body);
  if (m) return { action: "quit_app", app: cleanLabel(m[1]) };

  m = /^tap\s*\(?\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*\)?$/i.exec(body);
  if (m) return { action: "tap", x: Number(m[1]), y: Number(m[2]) };
  m = /^(?:long[- ]press|hold)\s*\(?\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*\)?$/i.exec(body);
  if (m) return { action: "long_press", x: Number(m[1]), y: Number(m[2]) };
  m = /^(?:tap|click|touch)\s+(.+)$/i.exec(body);
  if (m) return { action: "tap", text: cleanLabel(m[1]) };

  m = /^(?:type|write|enter)\s+(.+)$/i.exec(body);
  if (m) {
    const submit = /\b(?:and\s+)?(?:press\s+enter|submit|send)\b/i.test(lower);
    return { action: "type", text: cleanLabel(m[1]), ...(submit ? { submit: true } : {}) };
  }

  // "send hello on my phone" / "text Mom hi" — always gated by the approval
  // gate (submit + sensitive verb), never sent blindly.
  m = /^(?:send|text|message)\s+(.+)$/i.exec(body);
  if (m) return { action: "type", text: cleanLabel(m[1]), submit: true };

  m = /^(?:press|hit)\s+(?:the\s+)?(home(?:\s+button)?|lock|volume\s+up|volume\s+down)$/i.exec(body);
  if (m) return { action: "press", button: m[1].toLowerCase().replace(/\s*button|\s+/g, "_") };

  m = /^swipe\s+(up|down|left|right)\b/i.exec(body);
  if (m) return { action: "swipe", direction: m[1].toLowerCase() };

  m = /^(?:scroll\s+(down|up)\s+)?(?:to|until|find)\s+(.+)$/i.exec(body);
  if (/\bscroll\b/.test(lower) && m) {
    return { action: "scroll_collect", ...(m[1] ? { scroll: m[1].toLowerCase() } : {}), until: cleanLabel(m[2]) };
  }

  m = /^wait\s+for\s+(.+)$/i.exec(body);
  if (m) return { action: "wait_for", text: cleanLabel(m[1]) };

  m = /^(?:switch to|select|use)\s+(?:device\s+|phone\s+)?(.+)$/i.exec(body);
  if (m && !/^(?:my|the)\s+(?:iphone|phone)$/i.test(m[1])) return { action: "select_device", device: cleanLabel(m[1]) };

  return null;
}

/** Parse "approve ABCD" / "deny ABCD" spoken commands. */
export function parseApprovalCommand(command) {
  const m = /^(?:yes|yeah|approve|allow|confirm|okay|ok)\s+([a-z0-9]{4})\b/i.exec(str(command));
  if (m) return { decision: "approve", token: m[1].toUpperCase() };
  const d = /^(?:no|nope|deny|reject|cancel)\s+([a-z0-9]{4})\b/i.exec(str(command));
  if (d) return { decision: "deny", token: d[1].toUpperCase() };
  return null;
}

/** Compile a spoken two-or-more-step phone command into one atomic iphone_batch.
 *  e.g. "open Settings on my phone and tap Battery" */
export function parsePhoneBatch(command) {
  let raw = str(command)
    .replace(/^\s*(?:hey\s+|ok\s+)?(?:missy|jarvis)\s*[,:]?\s*/i, "")
    .replace(/\s+(?:on|in|to)\s+(?:my|the)\s+(?:iphone|phone|apple\s*phone)\b/gi, "")
    .replace(/[.?!]+$/, "")
    .trim();
  const parts = raw.split(/\s+(?:and\s+then|and|then|after\s+that)\s+/i).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const first = /^(?:open|launch|start)\s+(.+)$/i.exec(parts[0]);
  if (!first) return null;
  const steps = [{ tool: "iphone_launch_app", app: clean(first[1]) }];
  if (!steps[0].app) return null;
  for (const part of parts.slice(1)) {
    let step = null;
    let m = /^(?:tap|click|touch)\s+(.+)$/i.exec(part);
    if (m) step = { tool: "iphone_tap_element", text: clean(m[1]) };
    if (!step) {
      m = /^(?:type|write|enter)\s+(.+)$/i.exec(part);
      if (m) step = { tool: "iphone_type_text", text: clean(m[1]) };
    }
    if (!step) {
      m = /^(?:search\s+(?:for\s+)?|look\s+up)\s+(.+)$/i.exec(part);
      if (m) step = { tool: "iphone_type_text", text: clean(m[1]), submit: true };
    }
    if (!step) {
      m = /^(?:press|hit)\s+(home|lock|volume\s*up|volume\s*down)$/i.exec(part);
      if (m) step = { tool: "iphone_press_button", button: m[1].toLowerCase().replace(/\s+/g, "_") };
    }
    if (!step) {
      m = /^(?:wait\s+for)\s+(.+)$/i.exec(part);
      if (m) step = { tool: "iphone_wait_for", text: clean(m[1]) };
    }
    if (!step || steps.length >= BATCH_MAX_STEPS) return null;
    steps.push(step);
  }
  return { action: "batch", args: { steps, then: "elements" } };
}

// Known bundle ids used as a fallback when an app's display name doesn't match.
const KNOWN_BUNDLE_IDS = {
  instagram: "com.instagram.instagram",
  settings: "com.apple.Preferences",
  safari: "com.apple.mobilesafari",
  messages: "com.apple.MobileSMS",
  whatsapp: "net.whatsapp.WhatsApp",
  youtube: "com.google.ios.youtube",
  camera: "com.apple.camera",
  maps: "com.apple.Maps",
  notes: "com.apple.mobilenotes",
  photos: "com.apple.mobileslideshow",
  music: "com.apple.Music",
  tiktok: "com.zhiliaoapp.musically",
  netflix: "com.netflix.Netflix",
  spotify: "com.spotify.client",
  facebook: "com.facebook.Facebook",
  x: "com.twitter.Tweetie",
};

/** Resolve a display name to a bundle id if iphone_launch_app couldn't find it. */
async function resolveAppId(name) {
  const key = String(name || "").trim().toLowerCase();
  if (KNOWN_BUNDLE_IDS[key]) return KNOWN_BUNDLE_IDS[key];
  const list = await phoneTool("iphone_list_apps", { include_system: true });
  if (!list.ok) return "";
  for (const line of String(list.text || "").split(/\r?\n/)) {
    const lower = line.toLowerCase();
    const firstWord = lower.split(/[\s—\-(\[]/)[0];
    if (lower.includes(key) || (firstWord && key.includes(firstWord))) {
      const m = /[a-z0-9_-]+(?:\.[a-z0-9_-]+){1,}/i.exec(line);
      if (m) return m[0];
    }
  }
  return "";
}

/** Execute one phone action, enforcing the approval gate when needed. */
export async function executePhoneAction(input = {}, opts = {}) {
  let action = String(input?.action || "").toLowerCase().replace(/[\s-]+/g, "_");
  let args = { ...(input || {}) };
  delete args.action;
  delete args.approve;
  let call;

  // Voice convenience: "swipe up/down/left/right" needs screen dimensions.
  if ((action === "swipe" || action === "scroll") && str(args.direction)) {
    call = buildDirectionalSwipe(args.direction, args);
  } else {
    call = buildPhoneCall(action, args);
  }
  if (call?.error) return { ok: false, action, error: call.error, images: [] };

  const command = String(opts.command || "");
  const risk = classifyPhoneRisk(action, args, command);
  if (risk.risky) {
    const approved = opts.approve ? consumeApproval(opts.approve, call) : false;
    if (!approved) {
      const { token, summary } = createApproval(call, risk.summary, { command, action, args });
      return {
        ok: false, needsApproval: true, token, summary, action, tool: call.tool,
        error: `Approval needed for ${risk.summary}. Say "approve ${token}" (or "deny ${token}").`,
        images: [],
      };
    }
  }

  let r = await phoneTool(call.tool, call.args);
  rememberScreen(r);
  // Display-name lookup can fail on some locales/installs — retry with the
  // bundle id from our known list or iphone_list_apps.
  if (!r.ok && (action === "launch_app" || action === "quit_app") &&
      /no app named|not found|couldn't find|找不到/i.test(r.text || r.error || "")) {
    const resolved = await resolveAppId(call.args.app);
    if (resolved && resolved !== call.args.app) {
      const retry = await phoneTool(call.tool, { ...call.args, app: resolved });
      rememberScreen(retry);
      r = retry;
    }
  }
  return {
    ok: !!r.ok,
    action,
    tool: call.tool,
    output: r.text || r.error || (r.ok ? "ok" : "failed"),
    text: r.text || "",
    structured: r.structured || null,
    images: r.images || [],
    error: r.ok ? undefined : (r.error || r.text || "Phone action failed"),
  };
}

/** Voice-friendly summary of a phone tool result (Missy reads replies aloud). */
export function summarizePhoneOutput(action, output, structured) {
  const lines = String(output || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return "";
  const noun = action === "elements" ? "screen elements"
    : action === "list_apps" ? "apps"
    : action === "devices" ? "devices"
    : action === "scroll_collect" ? "rows" : "";
  if (noun && lines.length > 4) {
    return `${lines.length} ${noun} found. First few: ${lines.slice(0, 3).join("; ")}`.slice(0, 500);
  }
  return lines[0].slice(0, 500);
}

export function phoneAgentStatus() {
  return {
    ...phoneBridgeInfo(),
    actions: PHONE_ACTIONS,
    pendingApprovals: pendingApprovals(),
    batchMaxSteps: BATCH_MAX_STEPS,
  };
}
