import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const CFG = path.join(process.cwd(), ".data", "jarvis.json");

function run(cmd, args, ms) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = "";
    p.stdout?.on("data", (d) => { out += d.toString(); });
    p.stderr?.on("data", (d) => { out += d.toString(); });
    const t = setTimeout(() => { try { p.kill(); } catch {} }, ms);
    p.on("error", (e) => { clearTimeout(t); resolve({ ok: false, output: String(e?.message || e) }); });
    p.on("close", (code) => { clearTimeout(t); resolve({ ok: code === 0, output: out.trim().slice(0, 400) }); });
  });
}

/** POST /api/devices/connect { host: "192.168.x.x:5555" } — test ADB and save. */
export async function POST(request) {
  const b = await request.json().catch(() => ({}));
  const host = String(b?.host || "").trim();
  const name = String(b?.name || "").trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(host)) {
    return NextResponse.json({ error: "Invalid host (use IP:port)" }, { status: 400 });
  }
  let cfg = {};
  try { cfg = JSON.parse(await fs.readFile(CFG, "utf8")); } catch {}
  const adbPath = cfg.firetv?.adbPath || "adb";

  await run(adbPath, ["disconnect", host], 8000).catch(() => {});
  const r = await run(adbPath, ["connect", host], 12000);
  const ok = r.ok || /already connected|connected to/i.test(r.output);
  if (!ok || /unable to connect|refused|offline/i.test(r.output)) {
    return NextResponse.json({ ok: false, error: `Couldn't connect: ${r.output.slice(0, 160)}` }, { status: 502 });
  }
  // Verify the device is actually online (adapters can report "connected"
  // with an offline entry).
  const list = await run(adbPath, ["devices"], 8000);
  if (!new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s+device").test(list.output)) {
    return NextResponse.json({ ok: false, error: `Device offline: ${list.output.slice(0, 160)}` }, { status: 502 });
  }
  cfg.firetv = {
    ...(cfg.firetv || {}), enabled: true, host, adbPath,
    devices: { ...(cfg.firetv?.devices || {}), ...(name ? { [name]: host } : {}) },
    package: cfg.firetv?.package || "com.homestream.tv",
  };
  await fs.writeFile(CFG, JSON.stringify(cfg, null, 2));
  return NextResponse.json({ ok: true, host, output: r.output });
}
