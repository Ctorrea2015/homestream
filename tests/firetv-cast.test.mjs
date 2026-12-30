import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jarvisConfig, lanStreamUrl, toolFireTV } from "../lib/jarvis.js";

// Guard must accept every stream URL HomeStream's resolver can return,
// including Tier 2 Riptide's direct /torrents/<hash>/stream/<idx> URLs.
const cfg = { firetv: { enabled: false, host: "192.168.68.55:5555" } };

test("toolFireTV accepts Tier 2 Riptide swarm stream URLs", async () => {
  const r = await toolFireTV({
    streamUrl: "http://192.168.68.56:3031/torrents/" + "a".repeat(40) + "/stream/0",
    title: "Test Movie",
    device: "room",
  }, cfg);
  assert.notEqual(r.error, "streamUrl must come from play_movie, play_channel or play_team");
});

test("toolFireTV accepts HomeStream API stream URLs", async () => {
  for (const u of [
    "http://192.168.68.56:3000/api/torrent/stream?infoHash=" + "a".repeat(40),
    "http://192.168.68.56:3000/api/iptv/m3u/play?raw=1&index=317",
  ]) {
    const r = await toolFireTV({ streamUrl: u }, cfg);
    assert.notEqual(r.error, "streamUrl must come from play_movie, play_channel or play_team", u);
  }
});

test("lanStreamUrl rewrites Riptide loopback URLs to a LAN IP", () => {
  const u = new URL(lanStreamUrl("http://127.0.0.1:3031/torrents/" + "a".repeat(40) + "/stream/0"));
  assert.equal(u.port, "3031");
  assert.match(u.hostname, /^(192\.168\.|10\.|172\.)/);
  assert.doesNotMatch(u.hostname, /^127\./);
});

test("jarvisConfig preserves firetv.player override", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-firetv-cfg-"));
  fs.mkdirSync(path.join(dir, ".data"));
  fs.writeFileSync(path.join(dir, ".data", "jarvis.json"), JSON.stringify({
    firetv: { enabled: true, host: "192.168.68.55:5555", player: "nova" },
  }));
  const old = process.cwd();
  try {
    process.chdir(dir);
    const cfg = await jarvisConfig();
    assert.equal(cfg.firetv.player, "nova");
  } finally {
    process.chdir(old);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("toolFireTV rejects invented third-party URLs", async () => {
  const r = await toolFireTV({ streamUrl: "https://example.com/movie.mp4" }, cfg);
  assert.equal(r.error, "streamUrl must come from play_movie, play_channel or play_team");
});
