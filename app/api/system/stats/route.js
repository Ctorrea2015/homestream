import { NextResponse } from "next/server";
import os from "node:os";
import fs from "node:fs/promises";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/system/stats — live Pi health for the Jarvis HUD rings. */
export async function GET() {
  const cpus1 = os.cpus();
  await new Promise((r) => setTimeout(r, 500));
  const cpus2 = os.cpus();
  let idle = 0, total = 0;
  for (let i = 0; i < cpus1.length; i++) {
    const a = cpus1[i].times, b = cpus2[i].times;
    const d = (k) => (b[k] || 0) - (a[k] || 0);
    const t = d("user") + d("nice") + d("sys") + d("idle") + d("irq");
    idle += d("idle");
    total += t;
  }
  const cpu = total > 0 ? Math.round((1 - idle / total) * 100) : 0;
  const ramTotal = os.totalmem();
  const ramFree = os.freemem();
  let diskFreeGB = 0;
  try {
    const st = await fs.statfs(process.cwd());
    diskFreeGB = Number(st.bavail ?? st.bfree ?? 0) * Number(st.bsize ?? 4096) / 1073741824;
  } catch {}
  let ip = "";
  for (const ifaces of Object.values(os.networkInterfaces())) {
    const found = (ifaces || []).find((i) => i && i.family === "IPv4" && !i.internal);
    if (found) { ip = found.address; break; }
  }
  return NextResponse.json({
    cpu,
    ramUsedGB: Math.round(((ramTotal - ramFree) / 1073741824) * 10) / 10,
    ramTotalGB: Math.round(ramTotal / 1073741824),
    diskFreeGB: Math.round(diskFreeGB),
    uptimeHours: Math.round(os.uptime() / 3600),
    ip,
    at: Date.now(),
  });
}
