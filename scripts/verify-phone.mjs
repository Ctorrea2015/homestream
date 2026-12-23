#!/usr/bin/env node
/**
 * Hardware verification for Missy's phone agent. Run on the Pi/Linux host with
 * `iphone-control` installed, the iPhone paired, and HomeStream running.
 *
 *   BASE=http://127.0.0.1:3000 node scripts/verify-phone.mjs
 *
 * Checks, in order:
 *   1. Direct MCP bridge (lib/iphoneMcp.js -> iphone-control mcp --local)
 *   2. GET /api/jarvis exposes the phone tool
 *   3. Screenshot command returns a real image in the JSON response
 *   4. App launch uses upstream's `app` argument (not the old broken `name`)
 *   5. Risky command is gated behind an approval token, and "deny" cancels it
 */
import { phoneTool } from "../lib/iphoneMcp.js";

const BASE = (process.env.BASE || "http://127.0.0.1:3000").replace(/\/$/, "");
let failures = 0;

function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function ask(command, extra = {}) {
  const r = await fetch(`${BASE}/api/jarvis`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command, ...extra }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  return { code: r.status, ...j };
}

console.log(`HomeStream: ${BASE}`);
console.log(`iPhone control binary: ${process.env.IPHONE_CONTROL_BIN || "iphone-control"}\n`);

// 1. MCP bridge directly, bypassing Next.js entirely.
console.log("[1] Direct MCP bridge: iphone_status");
const st = await phoneTool("iphone_status", {});
check("iphone-control MCP responds", st.ok, st.error || st.text?.split("\n")[0]);
if (!st.ok) {
  console.log("\nRun `iphone-control doctor` and `iphone-control` (first-run pairing) on this host, then retry.");
  process.exit(1);
}
if (st.text) for (const line of st.text.split("\n").slice(0, 6)) console.log(`      ${line}`);

// 2. API status
console.log("\n[2] GET /api/jarvis");
let info;
try {
  const r = await fetch(`${BASE}/api/jarvis`, { signal: AbortSignal.timeout(10000) });
  info = await r.json();
  check("server reachable + phone actions listed", r.ok && Array.isArray(info.phone?.actions) && info.phone.actions.length >= 17,
    `${info.phone?.actions?.length || 0} actions`);
} catch (e) {
  check("server reachable", false, String(e?.message || e));
  console.log(`\nStart HomeStream first: cd ~/homestream && npm run start`);
  process.exit(1);
}

// 3. Screenshot -> image in response
console.log("\n[3] 'take a screenshot of my phone'");
const shot = await ask("Missy, take a screenshot of my phone").catch((e) => ({ error: String(e?.message || e) }));
const dataUrl = typeof shot.screenshot === "string" ? shot.screenshot : "";
const b64 = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : "";
check("screenshot request succeeded", shot.ok === true && shot.error == null, shot.error || shot.reply);
check("response contains a real JPEG", /^data:image\/(jpeg|jpg);base64,/.test(dataUrl) && b64.length > 1000,
  `${Math.round(b64.length * 0.75 / 1024)} KB`);
check("tool call was recorded", shot.toolCalls?.[0]?.name === "phone", shot.toolCalls?.[0]?.args?.action);
if (!shot.ok || !b64) console.log(`      detail: ${shot.toolCalls?.[0]?.result?.output || shot.reply || "(empty)"}`);

// 4. App launch -> `app` argument (regression test for the old `name` bug)
console.log("\n[4] 'open Settings on my phone'");
const launch = await ask("Missy, open Settings on my phone").catch((e) => ({ error: String(e?.message || e) }));
const launchArgs = launch.toolCalls?.find((t) => t.name === "phone")?.args || {};
check("launch_app sends `app`, not `name`", typeof launchArgs.app === "string" && launchArgs.app.length > 0 && launchArgs.name == null,
  JSON.stringify(launchArgs));
if (launch.ok !== true) console.log(`      daemon reply: ${launch.toolCalls?.[0]?.result?.output || launch.reply || launch.error || "(empty)"}`);

// 5. Approval gate + deny (never actually sends anything)
console.log("\n[5] Approval gate: 'send hello on my phone' (blocked on purpose)");
const risky = await ask("Missy, send hello on my phone").catch((e) => ({ error: String(e?.message || e) }));
check("risky action was NOT executed", risky.needsApproval === true && /^[A-F0-9]{4}$/.test(risky.token || ""),
  `token=${risky.token || "none"} | ${risky.reply || ""}`);
if (risky.needsApproval !== true) console.log(`      detail: ${JSON.stringify(risky.steps || [])}`);
if (risky.token) {
  const denied = await ask(`deny ${risky.token}`).catch((e) => ({ error: String(e?.message || e) }));
  check("spoken 'deny <token>' cancels it", denied.denied === true, denied.reply);
}

console.log(`\n${failures ? `${failures} check(s) failed` : "ALL CHECKS PASSED — Missy can drive your iPhone."}`);
process.exit(failures ? 1 : 0);
