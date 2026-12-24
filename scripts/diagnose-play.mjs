#!/usr/bin/env node
/** One-shot playback + downloads diagnostic on the Pi.
 *  Run: node scripts/diagnose-play.mjs
 *  Uses node:http so the Host header really is the Tailscale address (undici's
 *  fetch ignores Host), matching what the iPhone receives. */
import http from "node:http";

const BASE = process.env.BASE || "http://127.0.0.1:3000";
const HOST = process.env.HOST_HEADER || "100.93.204.117:3000";
const url = new URL(BASE);

function req(path, { method = "GET", body = null, timeout = 90000 } = {}) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: url.hostname, port: url.port || 80, path, method,
      headers: {
        Host: HOST,
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
      },
      timeout,
    }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, ...JSON.parse(text) }); }
        catch { resolve({ status: res.statusCode, raw: text.slice(0, 200) }); }
      });
    });
    r.on("timeout", () => { r.destroy(new Error("TIMEOUT")); });
    r.on("error", (e) => resolve({ error: String(e?.code || e?.message || e) }));
    if (data) r.write(data);
    r.end();
  });
}

console.log(`=== HomeStream ${BASE} (Host: ${HOST}) ===`);
const info = await req("/api/jarvis", { timeout: 15000 });
if (info.error) console.log(`config: FAILED ${info.error}`);
else console.log(`config: gemini=${info.configured} local=${info.ollama?.model} phonePageUrl=${info.phone?.phonePageUrl}`);

for (const command of ["Missy, play ESPN", "Missy, play The Hunchback", "Missy, play Fear Factor season 1 episode 3"]) {
  const r = await req("/api/jarvis", { method: "POST", body: { command }, timeout: 180000 });
  if (r.error) { console.log(`\n"${command}" -> REQUEST FAILED: ${r.error}`); continue; }
  const calls = (r.toolCalls || []).map((t) => `${t.name}(${JSON.stringify(t.args)}) ok=${t.result?.ok}`).join(", ") || "NONE";
  const streamUrl = (r.toolCalls || []).map((t) => t.result?.streamUrl).find(Boolean) || "";
  console.log(`\n"${command}" -> HTTP ${r.status} provider=${r.provider} model=${r.model || "-"}`);
  console.log(`  reply: ${r.reply || r.error || "(empty)"}`);
  console.log(`  tools: ${calls}`);
  console.log(`  streamUrl: ${streamUrl || "NONE"}`);
  if (streamUrl) {
    const localPath = new URL(streamUrl).pathname + new URL(streamUrl).search;
    const h = await req(localPath, { method: "HEAD", timeout: 8000 });
    console.log(`  stream HEAD: ${h.error || `${h.status} ${h.raw || ""}`}`);
  }
}

const t = await req("/api/torrent/list", { timeout: 15000 });
console.log(`\ndownloads: ${t.error ? `FAILED ${t.error}` : `${t.torrents?.length ?? "ERROR"} ${(t.torrents || []).slice(0, 5).map((x) => `${x.name} ${x.progress}% ${x.engine}`).join(" | ")}`}`);

const h = await req("/api/rqbit/health", { timeout: 8000 });
console.log(`watchdog: ${h.error ? `FAILED ${h.error}` : JSON.stringify(h)}`);
