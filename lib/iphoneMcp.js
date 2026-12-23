import { spawn } from "node:child_process";

/**
 * Minimal MCP stdio client for `iphone-control` (Derrors/iphone-control).
 * Missy runs on the same Linux host as the daemon, so we spawn the MCP server
 * as a child process and speak JSON-RPC 2.0 over newline-delimited stdio.
 * No new npm dependency. Fails gracefully if iphone-control isn't installed.
 */
let child = null;
let nextId = 1;
let buffer = "";
const pending = new Map();
let initialized = false;
let spawnError = null;
let spawnErrorAt = 0;
const SPAWN_COOLDOWN = 3000;

function bin() { return process.env.IPHONE_CONTROL_BIN || "iphone-control"; }
// Inside a task (`iphone-control task run`), actions wait while the user pauses
// or takes over on the control page — the default 25s timeout is too short.
const DEFAULT_TIMEOUT = process.env.IPHONE_CONTROL_TASK_TOKEN ? 120000 : 25000;

export function phoneBridgeInfo() {
  return {
    taskMode: !!process.env.IPHONE_CONTROL_TASK_TOKEN,
    taskId: process.env.IPHONE_CONTROL_TASK_ID || "",
    socket: process.env.IPHONE_CONTROL_SOCKET || process.env.ICTL_SOCKET || "default",
  };
}
function args() {
  const a = [];
  if (process.env.IPHONE_CONTROL_SOCKET) a.push("--socket", process.env.IPHONE_CONTROL_SOCKET);
  a.push("mcp", "--local");
  return a;
}

function ensureProcess() {
  if (child && child.exitCode === null && !child.killed) return child;
  buffer = "";
  pending.clear();
  initialized = false;
  try {
    child = spawn(bin(), args(), {
      env: { ...process.env, IPHONE_CONTROL_LANG: "en" },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    child = null;
    throw new Error("iphone-control not installed");
  }
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    }
  });
  child.stderr.on("data", () => {}); // daemon logs are noisy — ignore
  child.on("error", (e) => {
    spawnError = `iphone-control not installed or failed to start: ${e?.message || e}`;
    spawnErrorAt = Date.now(); // cooldown so we don't respawn in a tight loop — but DO recover when the daemon comes up
    child = null;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(spawnError)); }
    pending.clear();
  });
  child.on("exit", () => {
    child = null;
    initialized = false;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("iphone-control MCP exited"));
    }
    pending.clear();
  });
  return child;
}

function request(method, params = {}, timeoutMs = 20000) {
  if (spawnError && Date.now() - spawnErrorAt < SPAWN_COOLDOWN) {
    return Promise.reject(new Error(spawnError));
  }
  spawnError = null; // cooldown elapsed — give the daemon another chance
  const p = ensureProcess();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`iphone-control ${method} timed out`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function ensureReady() {
  if (initialized) return;
  const res = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "HomeStream-Missy", version: "1.0" },
  }, 12000);
  if (res.error) throw new Error(res.error.message || "MCP initialize failed");
  ensureProcess().stdin.write(JSON.stringify({
    jsonrpc: "2.0", method: "notifications/initialized", params: {},
  }) + "\n");
  initialized = true;
}

/** Call an iphone-control MCP tool.
 *  Returns { ok, text, structured, images } — images are JPEG base64 entries from
 *  screenshot / then=screenshot results, kept so a multimodal model can see the phone. */
export async function phoneTool(name, args = {}, timeoutMs = DEFAULT_TIMEOUT) {
  try {
    await ensureReady();
    const res = await request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.error) return { ok: false, error: res.error.message || String(res.error) };
    const result = res.result || {};
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .filter((c) => c && c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .slice(0, 4000);
    const images = content
      .filter((c) => c && c.type === "image" && typeof c.data === "string" && c.data.length < 6_000_000)
      .map((c) => ({ mimeType: c.mimeType || "image/jpeg", data: c.data }));
    return {
      ok: result.isError !== true,
      text,
      structured: result.structuredContent || null,
      images,
      error: result.isError === true ? (text || "phone tool returned an error") : undefined,
    };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), images: [] };
  }
}
