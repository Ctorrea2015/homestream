import fs from "node:fs/promises";
import path from "node:path";

/**
 * PROJECTOR COMMAND CHANNEL
 *
 * The HY300 projector has no ADB, so the HomeStream app on it polls this
 * queue for commands. Missy (running on the Pi) enqueues commands here.
 * A monotonic id lets the app fetch only what it hasn't seen yet.
 */
const CMD_PATH = path.join(process.cwd(), ".data", "projector-commands.json");
const MAX_COMMANDS = 200;
const MAX_AGE_MS = 30 * 60 * 1000; // drop commands older than 30 min

async function readAll() {
  try {
    const j = JSON.parse(await fs.readFile(CMD_PATH, "utf8"));
    return Array.isArray(j.commands) ? j.commands : [];
  } catch {
    return [];
  }
}

async function writeAll(commands) {
  await fs.mkdir(path.dirname(CMD_PATH), { recursive: true });
  await fs.writeFile(CMD_PATH, JSON.stringify({ commands }));
}

/** Add a command and return the stored record (with its id/at). */
export async function enqueueProjectorCommand(cmd) {
  const commands = await readAll();
  const id = commands.reduce((m, c) => Math.max(m, Number(c.id) || 0), 0) + 1;
  const record = { id, at: Date.now(), ...cmd };
  const kept = commands
    .filter((c) => Date.now() - (Number(c.at) || 0) < MAX_AGE_MS)
    .slice(-MAX_COMMANDS);
  kept.push(record);
  await writeAll(kept);
  return record;
}

/** Commands newer than `since`. */
export async function getProjectorCommands(since = 0) {
  const commands = await readAll();
  return commands.filter((c) => Number(c.id) > Number(since));
}

/** Current head id — used by the app to skip commands issued before install. */
export async function projectorCommandHead() {
  const commands = await readAll();
  return commands.reduce((m, c) => Math.max(m, Number(c.id) || 0), 0);
}

/** Drop all queued commands (e.g. stale ones with unreachable URLs). */
export async function clearProjectorCommands() {
  await writeAll([]);
}

// The projector app polls /api/projector/commands every ~1.5s while it's
// running. That poll is a power-state heartbeat: if it's recent the projector
// is ON; if it stopped the projector is OFF (or in standby).
const HEARTBEAT_PATH = path.join(process.cwd(), ".data", "projector-heartbeat.json");

export async function touchProjectorHeartbeat() {
  try {
    await fs.mkdir(path.dirname(HEARTBEAT_PATH), { recursive: true });
    await fs.writeFile(HEARTBEAT_PATH, JSON.stringify({ at: Date.now() }));
  } catch {}
}

export async function projectorHeartbeatAge() {
  try {
    const j = JSON.parse(await fs.readFile(HEARTBEAT_PATH, "utf8"));
    return typeof j.at === "number" ? Date.now() - j.at : null;
  } catch {
    return null; // never seen
  }
}
