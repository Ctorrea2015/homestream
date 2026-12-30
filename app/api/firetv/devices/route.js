import { NextResponse } from "next/server";
import { spawn } from "node:child_process";
import { jarvisConfig } from "@/lib/jarvis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Configured Fire TV devices (from .data/jarvis.json) + ADB online status. */
export async function GET() {
  const cfg = await jarvisConfig();
  const entries = Object.entries(cfg.firetv?.devices || {});
  if (cfg.firetv?.host && !entries.some(([, h]) => h === cfg.firetv.host)) {
    entries.push(["Default", cfg.firetv.host]);
  }
  let out = "";
  try {
    out = await new Promise((resolve) => {
      const p = spawn(cfg.firetv?.adbPath || "adb", ["devices"], { windowsHide: true });
      let s = "";
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(s); } };
      p.stdout?.on("data", (d) => { s += d.toString(); });
      p.on("error", finish);
      p.on("close", finish);
      setTimeout(() => { try { p.kill(); } catch {} finish(); }, 5000);
    });
  } catch {}
  const online = new Set();
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\s+device\b/.exec(line.trim());
    if (m) online.add(m[1]);
  }
  const adb = cfg.firetv?.adbPath || "adb";
  const players = new Map();
  for (const [, host] of entries) {
    if (!online.has(host)) continue;
    const check = (pkgName) => new Promise((resolve) => {
      const p = spawn(adb, ["-s", host, "shell", "pm", "list", "packages", pkgName], { windowsHide: true });
      let s = "";
      let done = false;
      const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
      p.stdout?.on("data", (d) => { s += d.toString(); });
      p.on("error", () => finish(false));
      p.on("close", (code) => finish(code === 0 && s.includes(pkgName)));
      setTimeout(() => { try { p.kill(); } catch {} finish(s.includes(pkgName)); }, 8000);
    }).catch(() => false);
    const [nova, mpv] = await Promise.all([
      check("app.mpvnova.player"),
      check("is.xyz.mpv"),
    ]);
    players.set(host, { nova, mpv });
  }
  return NextResponse.json({
    ok: true,
    devices: entries.map(([name, host]) => ({
      name, host, online: online.has(host),
      nova: online.has(host) && (players.get(host)?.nova || cfg.firetv?.player === "nova"),
      mpv: online.has(host) && (players.get(host)?.mpv || cfg.firetv?.player === "mpv"),
    })),
    default: cfg.firetv?.host || "",
  });
}
