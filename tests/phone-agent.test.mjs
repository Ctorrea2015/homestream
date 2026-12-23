import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Keep approval persistence out of the real .data directory during tests.
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hs-phone-test-"));
process.env.IPHONE_CONTROL_APPROVALS_FILE = path.join(TEST_DIR, "approvals.json");

import {
  buildPhoneCall,
  buildDirectionalSwipe,
  rememberScreen,
  classifyPhoneRisk,
  createApproval,
  consumeApproval,
  denyApproval,
  getApproval,
  parseApprovalCommand,
  parsePhoneBatch,
  phoneActionFromCommand,
  executePhoneAction,
  summarizePhoneOutput,
  phoneAgentStatus,
  pendingApprovals,
  PHONE_ACTIONS,
} from "../lib/phoneAgent.js";
import { watcherStatus, stopReelWatcher } from "../lib/reelWatcher.js";

test("all advertised actions map to valid upstream MCP calls", () => {
  for (const action of PHONE_ACTIONS) {
    const args = {
      app: "Settings", text: "Battery", url: "https://example.com",
      button: "home", x: 120, y: 300, direction: "up", device: "auto",
      from_x: 200, from_y: 700, to_x: 200, to_y: 300,
      steps: [{ tool: "iphone_launch_app", app: "Settings" }],
    };
    const call = buildPhoneCall(action, args);
    assert.ok(call.tool && call.tool.startsWith("iphone_"), `${action} -> ${JSON.stringify(call)}`);
    assert.equal(typeof call.args, "object");
  }
});

test("launch_app and quit_app send `app`, not `name`", () => {
  assert.deepEqual(buildPhoneCall("launch_app", { app: "Settings" }), { tool: "iphone_launch_app", args: { app: "Settings" } });
  assert.deepEqual(buildPhoneCall("quit_app", { name: "Settings" }), { tool: "iphone_terminate_app", args: { app: "Settings" } });
});

test("then and validation work for acting tools", () => {
  assert.equal(buildPhoneCall("tap", { text: "OK", then: "elements" }).args.then, "elements");
  assert.equal(buildPhoneCall("tap", { x: 10, y: 20 }).tool, "iphone_tap");
  assert.equal(buildPhoneCall("type", {}).error, "type needs text");
  assert.equal(buildPhoneCall("press", { button: "back" }).error, "press needs home / volume_up / volume_down / lock");
  assert.equal(buildPhoneCall("open_url", { url: "example.com" }).error, "open_url needs a full http(s) URL or URL scheme");
  assert.ok(buildPhoneCall("batch", { steps: [{ tool: "iphone_status" }] }).error); // disallowed in batch
  assert.ok(buildPhoneCall("batch", { steps: [{ tool: "wait", seconds: 9 }] }).error); // > 5s
});

test("directional swipes use remembered screen size", () => {
  rememberScreen({ structured: { width: 390, height: 844 } });
  const up = buildDirectionalSwipe("up");
  assert.equal(up.tool, "iphone_swipe");
  assert.ok(up.args.from_y > up.args.to_y);
  const left = buildDirectionalSwipe("left");
  assert.ok(left.args.from_x > left.args.to_x);
});

test("risk classification gates pay/send/delete and Return submission", () => {
  assert.equal(classifyPhoneRisk("status", {}, "pay $50").risky, false);
  assert.equal(classifyPhoneRisk("type", { text: "hello" }, "type hello on my phone").risky, false);
  assert.equal(classifyPhoneRisk("type", { text: "hello", submit: true }, "type hello on my phone").risky, true);
  assert.equal(classifyPhoneRisk("tap", { text: "Send" }, "send a message on my phone").risky, true);
  assert.equal(classifyPhoneRisk("batch", { steps: [{ tool: "iphone_type_text", text: "hi", submit: true }] }, "open messages on my phone").risky, true);
});

test("approval tokens are bound to the exact action and can be denied", () => {
  const call = buildPhoneCall("type", { text: "hello", submit: true });
  const { token } = createApproval(call, "test", { command: "send hello", action: "type", args: { text: "hello", submit: true } });
  assert.match(token, /^[A-F0-9]{4}$/);
  assert.equal(consumeApproval(token, buildPhoneCall("type", { text: "goodbye", submit: true })), false);
  assert.equal(consumeApproval(token, call), true);
  assert.equal(getApproval(token), null);

  const second = createApproval(call, "test").token;
  assert.ok(parseApprovalCommand(`approve ${second}`));
  assert.deepEqual(parseApprovalCommand(`deny ${second}`), { decision: "deny", token: second });
  assert.equal(denyApproval(second), true);
});

test("approvals survive a server restart / cache reset", () => {
  const call = buildPhoneCall("type", { text: "persist me", submit: true });
  const { token } = createApproval(call, "persist test");
  delete globalThis.__hsPhoneApprovals; // simulate a fresh process
  assert.equal(getApproval(token)?.summary, "persist test");
  assert.equal(consumeApproval(token, call), true);
  delete globalThis.__hsPhoneApprovals;
  assert.equal(getApproval(token), null);
});

test("executePhoneAction short-circuits risky actions before touching MCP", async () => {
  for (const p of pendingApprovals()) denyApproval(p.token);
  const r = await executePhoneAction(
    { action: "type", text: "hello", submit: true },
    { command: "send hello on my phone" }
  );
  assert.equal(r.ok, false);
  assert.equal(r.needsApproval, true);
  assert.match(r.error, /approve [A-F0-9]{4}/i);
  assert.equal(await executePhoneAction({ action: "type", text: "hello", submit: true }, { command: "send hello on my phone", approve: "WRONG" }).then((x) => x.needsApproval), true);
  denyApproval(r.token);
});

test("spoken one-step and compound phone commands", () => {
  assert.deepEqual(phoneActionFromCommand("Missy, take a screenshot of my phone"), { action: "screenshot" });
  assert.deepEqual(phoneActionFromCommand("what's on my phone screen"), { action: "elements" });
  assert.deepEqual(phoneActionFromCommand("open Settings on my phone"), { action: "launch_app", app: "Settings" });
  assert.deepEqual(phoneActionFromCommand("tap (120, 300) on my phone"), { action: "tap", x: 120, y: 300 });
  assert.deepEqual(phoneActionFromCommand("swipe up on my phone"), { action: "swipe", direction: "up" });
  assert.deepEqual(phoneActionFromCommand("Missy, send hello on my phone"), { action: "type", text: "hello", submit: true });
  assert.equal(classifyPhoneRisk("type", { text: "hello", submit: true }, "Missy, send hello on my phone").risky, true);
  assert.equal(phoneActionFromCommand("open Settings on my phone and then do something weird"), null);

  const batch = parsePhoneBatch("Missy, open Settings on my phone and tap Battery then tap General");
  assert.deepEqual(batch, {
    action: "batch",
    args: {
      steps: [
        { tool: "iphone_launch_app", app: "Settings" },
        { tool: "iphone_tap_element", text: "Battery" },
        { tool: "iphone_tap_element", text: "General" },
      ],
      then: "elements",
    },
  });
  assert.equal(parsePhoneBatch("open Settings on my phone"), null);
});

test("task mode is reported in phone status and extends MCP timeout", () => {
  const before = { token: process.env.IPHONE_CONTROL_TASK_TOKEN, id: process.env.IPHONE_CONTROL_TASK_ID };
  try {
    process.env.IPHONE_CONTROL_TASK_TOKEN = "TESTTOKEN";
    process.env.IPHONE_CONTROL_TASK_ID = "task-42";
    const s = phoneAgentStatus();
    assert.equal(s.taskMode, true);
    assert.equal(s.taskId, "task-42");
  } finally {
    if (before.token === undefined) delete process.env.IPHONE_CONTROL_TASK_TOKEN;
    else process.env.IPHONE_CONTROL_TASK_TOKEN = before.token;
    if (before.id === undefined) delete process.env.IPHONE_CONTROL_TASK_ID;
    else process.env.IPHONE_CONTROL_TASK_ID = before.id;
  }
});

test("reel watcher reports idle state and stops cleanly", () => {
  stopReelWatcher();
  const s = watcherStatus();
  assert.equal(s.active, false);
  assert.equal(typeof s.swipes, "number");
});

test("voice summaries keep long element/app lists short", () => {
  assert.equal(summarizePhoneOutput("launch_app", "Launched Settings"), "Launched Settings");
  const long = Array.from({ length: 120 }, (_, i) => `Button "Item ${i}"`).join("\n");
  const s = summarizePhoneOutput("elements", long);
  assert.match(s, /^120 screen elements found/);
  assert.ok(s.length <= 500);
});
