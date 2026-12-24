#!/usr/bin/env node
/** One-shot playback + downloads diagnostic on the Pi.
 *  Run: node scripts/diagnose-play.mjs
 *  Calls 127.0.0.1 with Host = the Tailscale address (the Pi cannot hairpin to
 *  its own 100.x IP, but the iPhone can) so stream URLs match what the app gets. */
const BASE = (process.env.BASE || "http://127.0.0.1:3000").replace(/\/$/, "");
const HOST = process.env.HOST_HEADER || "100.93.204.117:3000";
const headers = { "Content-Type": "application/json", Host: HOST };

const get = async (path, timeout = 15000) => {
  try {
    const r = await fetch(`${BASE}${path}`, { headers, signal: AbortSignal.timeout(timeout) });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  } catch (e) { return { error: String(e?.cause?.code || e?.message || e) }; }
};
const post = async (command, timeout = 90000) => {
  try {
    const r = await fetch(`${BASE}/api/jarvis`, {
      method: "POST", headers, body: JSON.stringify({ command }),
      signal: AbortSignal.timeout(timeout),
    });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  } catch (e) { return { error: String(e?.cause?.code || e?.message || e) }; }
};

console.log(`=== HomeStream ${BASE} (Host: ${HOST}) ===`);
const info = await get("/api/jarvis");
if (info.error) console.log(`config: FAILED ${info.error}`);
else console.log(`config: gemini=${info.configured} local=${info.ollama?.model} phonePageUrl=${info.phone?.phonePageUrl}`);

for (const command of ["Missy, play ESPN", "Missy, play The Hunchback", "Missy, play Fear Factor season 1 episode 3"]) {
  const r = await post(command);
  if (r.error) { console.log(`\n"${command}" -> REQUEST FAILED: ${r.error}`); continue; }
  const calls = (r.toolCalls || []).map((t) => `${t.name}(${JSON.stringify(t.args)}) ok=${t.result?.ok}`).join(", ") || "NONE";
  const url = (r.toolCalls || []).map((t) => t.result?.streamUrl).find(Boolean) || "";
  console.log(`\n"${command}" -> HTTP ${r.status} provider=${r.provider} model=${r.model || "-"}`);
  console.log(`  reply: ${r.reply || r.error || "(empty)"}`);
  console.log(`  tools: ${calls}`);
  console.log(`  streamUrl: ${url || "NONE"}`);
  if (url) {
    // Check the local port directly (Pi can't hairpin to its own 100.x IP).
    const localUrl = url.replace(/^https?:\/\/[^/]+/, BASE);
    try {
      const h = await fetch(localUrl, { method: "HEAD", signal: AbortSignal.timeout(8000) });
      console.log(`  stream HEAD: ${h.status} ${h.headers.get("content-type") || ""}`);
    } catch (e) { console.log(`  stream HEAD: FAILED ${String(e?.cause?.code || e?.message || e)}`); }
  }
}

const t = await get("/api/torrent/list");
console.log(`\ndownloads: ${t.error ? `FAILED ${t.error}` : `${t.torrents?.length ?? "ERROR"} ${(t.torrents || []).slice(0, 5).map((x) => `${x.name} ${x.progress}% ${x.engine}`).join(" | ")}`}`);

const h = await get("/api/rqbit/health", 8000);
console.log(`watchdog: ${h.error ? `FAILED ${h.error}` : JSON.stringify(h)}`);
