import { NextResponse } from "next/server";
import os from "node:os";
import net from "node:net";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Fast parallel port probe on the Pi's LAN subnet for ADB (5555). */
function probe(host, port, ms) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(ms);
    s.on("connect", () => finish(true));
    s.on("error", () => finish(false));
    s.on("timeout", () => finish(false));
  });
}

function lanSubnet() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === "IPv4" && !ni.internal && /^192\.168\.|^10\./.test(ni.address)) {
        const parts = ni.address.split(".");
        return `${parts[0]}.${parts[1]}.${parts[2]}.`;
      }
    }
  }
  return "192.168.68.";
}

export async function GET() {
  const prefix = lanSubnet();
  const tasks = [];
  for (let i = 1; i <= 254; i++) tasks.push(`${prefix}${i}`);
  // Scan in chunks to avoid socket exhaustion.
  const found = [];
  for (let i = 0; i < tasks.length; i += 64) {
    const chunk = tasks.slice(i, i + 64);
    const res = await Promise.all(chunk.map((h) => probe(h, 5555, 800).then((ok) => ok ? h : null)));
    found.push(...res.filter(Boolean));
  }
  return NextResponse.json({ ok: true, subnet: prefix, devices: found.map((host) => ({ host: `${host}:5555`, name: host })) });
}
