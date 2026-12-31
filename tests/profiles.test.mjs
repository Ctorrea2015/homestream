import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "homestream-profiles-"));
process.env.HOMESTREAM_DATA_DIR = dir;

const { readProfiles, writeProfiles, sanitizeProfile } = await import("../lib/profiles.js");
const { readProgress, writeProgress, itemsForProfile } = await import("../lib/progress.js");

test("reads a default profile when no file exists", async () => {
  const d = await readProfiles();
  assert.equal(d.profiles.length, 1);
  assert.equal(d.defaultProfileId, d.profiles[0].id);
});

test("sanitizeProfile validates names, presets and photos", () => {
  assert.throws(() => sanitizeProfile({ name: "   " }), /name/i);
  const p = sanitizeProfile({ name: "  Cristian  ", avatar: "🐼", color: "#3b7ea1" });
  assert.equal(p.name, "Cristian");
  assert.equal(p.avatar, "🐼");
  assert.equal(p.color, "#3b7ea1");
  assert.match(p.id, /^p_/);
  // Unknown avatar or bad hex falls back safely
  const bad = sanitizeProfile({ name: "Adrian", avatar: "javascript:alert(1)", color: "red" });
  assert.equal(bad.avatar, "🦁");
  assert.equal(bad.color, "#c77d1a");
  const photo = sanitizeProfile({ name: "Karina", avatar: "data:image/jpeg;base64,/9j/4AAQ" });
  assert.ok(photo.avatar.startsWith("data:image/jpeg"));
});

test("profiles persist and keep a valid default", async () => {
  const d = await readProfiles();
  const second = sanitizeProfile({ name: "Karina" });
  d.profiles.push(second);
  d.defaultProfileId = second.id;
  await writeProfiles(d);
  const loaded = await readProfiles();
  assert.equal(loaded.profiles.length, 2);
  assert.equal(loaded.defaultProfileId, second.id);
});

test("progress is isolated per profile and migrates legacy items once", async () => {
  const legacy = { id: "movie-1", title: "Legacy", position: 120, duration: 600, updatedAt: "2026-01-01T00:00:00Z" };
  await writeProgress({ items: [legacy] });
  const d = await readProgress();
  assert.equal(itemsForProfile(d, "p_a")[0].title, "Legacy");
  d.byProfile.p_b = [];
  await writeProgress(d);

  const d2 = await readProgress();
  assert.equal(itemsForProfile(d2, "p_b").length, 0, "new profiles start clean after migration");
  d2.byProfile.p_a = [{ ...legacy, title: "A only" }];
  await writeProgress(d2);

  const d3 = await readProgress();
  assert.equal(itemsForProfile(d3, "p_a")[0].title, "A only");
  assert.equal(itemsForProfile(d3, "p_b").length, 0);
});

await fs.rm(dir, { recursive: true, force: true });
