#!/usr/bin/env node
/** One-shot playback + downloads diagnostic on the Pi.
 *  Run: BASE=http://127.0.0.1:3000 node scripts/diagnose-play.mjs
 *  (use -H 'Host: 100.x.x.x:3000' equivalent by setting BASE to the Tailscale URL
 *   when testing what the iPhone receives). */
const BASE = (process.env.BASE || "http://127.0.0.1:3000").replace(/\/$/, "");
const post = async (command) => {
  const r = await fetch(`${BASE}/api/jarvis`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command }), signal: AbortSignal.timeout(120000),
  });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

console.log(`=== HomeStream ${BASE} ===`);
try {
  const info = await (await fetch(`${BASE}/api/jarvis`, { signal: AbortSignal.timeout(10000) })).json();
  console.log(`config: gemini=${info.configured} local=${info.ollama?.model} phonePageUrl=${info.phone?.phonePageUrl}`);
} catch (e) { console.log(`config: FAILED ${e.message}`); }

for (const command of ["Missy, play ESPN", "Missy, play The Hunchback", "Missy, play Fear Factor season 1 episode 3"]) {
  const r = await post(command);
  const calls = (r.toolCalls || []).map((t) => `${t.name}(${JSON.stringify(t.args)}) ok=${t.result?.ok}`).join(", ") || "NONE";
  const url = (r.toolCalls || []).map((t) => t.result?.streamUrl).find(Boolean) || "";
  console.log(`\n"${command}" -> HTTP ${r.status} provider=${r.provider} model=${r.model || "-"}`);
  console.log(`  reply: ${r.reply || r.error || "(empty)"}`);
  console.log(`  tools: ${calls}`);
  console.log(`  streamUrl: ${url || "NONE"}`);
  if (url) {
    try {
      const h = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(8000) });
      console.log(`  stream HEAD: ${h.status} ${h.headers.get("content-type") || ""}`);
    } catch (e) { console.log(`  stream HEAD: FAILED ${e.message}`); }
  }
}

try {
  const t = await (await fetch(`${BASE}/api/torrent/list`, { signal: AbortSignal.timeout(10000) })).json();
  console.log(`\ndownloads: ${t.torrents?.length ?? "ERROR"} ${(t.torrents || []).slice(0, 5).map((x) => `${x.name} ${x.progress}% ${x.engine}`).join(" | ")}`);
} catch (e) { console.log(`\ndownloads: FAILED ${e.message}`); }

try {
  const h = await (await fetch(`${BASE}/api/rqbit/health`, { signal: AbortSignal.timeout(5000) })).json();
  console.log(`watchdog: ${JSON.stringify(h)}`);
} catch (e) { console.log(`watchdog: FAILED ${e.message}`); }
