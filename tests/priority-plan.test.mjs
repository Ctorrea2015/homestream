import test from "node:test";
import assert from "node:assert/strict";
import { classifyRead, computePlan, POLICY, MIB } from "../custom-engine/priorityPlan.js";

test("computePlan orders playhead, read-ahead and container tail", () => {
  const size = 4 * 1024 * MIB;
  const plan = computePlan({ position: 10 * MIB, size, byteRate: 2 * MIB });
  assert.equal(plan.anchors[0].purpose, "playhead");
  assert.equal(plan.anchors[0].from, 10 * MIB);
  assert.equal(plan.anchors[1].purpose, "read-ahead");
  assert.equal(plan.anchors[2].purpose, "container-tail");
  assert.equal(plan.anchors[2].to, size);
  assert.ok(plan.criticalBytes >= POLICY.criticalBytes);
  assert.ok(plan.window >= POLICY.minWindow);
});

test("read-ahead window scales with bitrate and caps at maxWindow", () => {
  const verySlow = computePlan({ position: 0, size: 10 * 1024 * MIB, byteRate: 100_000 });
  const slow = computePlan({ position: 0, size: 10 * 1024 * MIB, byteRate: 500_000 });
  const fast = computePlan({ position: 0, size: 10 * 1024 * MIB, byteRate: 20 * MIB });
  assert.equal(verySlow.window, POLICY.minWindow);
  assert.equal(slow.window, 500_000 * POLICY.readAheadSecs);
  assert.ok(fast.window > slow.window);
  assert.ok(fast.window <= POLICY.maxWindow);
});

test("classifyRead detects forward jumps and backward seeks", () => {
  const prev = { position: 100 * MIB, byteRate: 1 * MIB, at: Date.now() - 2000 };
  assert.equal(classifyRead(prev, 101 * MIB).isSeek, false);
  assert.equal(classifyRead(prev, 200 * MIB).isSeek, true);  // forward jump > 8 MiB
  assert.equal(classifyRead(prev, 20 * MIB).isSeek, true);   // backward seek
  assert.ok(classifyRead(prev, 200 * MIB).byteRate > 0);
});

test("container-tail anchor is omitted for small files", () => {
  const plan = computePlan({ position: 0, size: MIB, byteRate: 1 * MIB });
  assert.equal(plan.anchors.some((a) => a.purpose === "container-tail"), false);
});
