// Run with:  node --test tests/policy-engine.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  authorizeToolCall, MAX_TOOL_CALLS_PER_TURN, MAX_DEVICE_ACTIONS_PER_TURN,
} from "../policy-engine.js";
import { isUnifiedAgentEnabled, executionMode } from "../feature-flags.js";

const OWNER_EMAIL = "owner@example.com";
const owner = Object.freeze({ sub: "google-sub-1", email: OWNER_EMAIL, email_verified: true });
const other = Object.freeze({ sub: "google-sub-2", email: "other@example.com", email_verified: true });
const env = Object.freeze({ ULTRON_OWNER_EMAIL: OWNER_EMAIL });
const baseline = ["web.read", "github.read"];

const decide = (overrides = {}) => authorizeToolCall({
  identity: owner,
  env,
  grants: baseline,
  counters: { toolCalls: 0, deviceActions: 0 },
  ...overrides,
});

test("a signed-in owner can read a phone screenshot without approval", () => {
  const result = decide({ toolId: "device.screenshot", args: {} });
  assert.equal(result.allowed, true);
  assert.equal(result.decision, "allow");
  assert.equal(result.risk, "sensitive_read");
  assert.equal(result.sensitive, true);
});

test("phone control actions need approval and carry no permit yet", () => {
  const tap = decide({ toolId: "device.tap", args: { x: 10, y: 20 } });
  assert.equal(tap.allowed, false);
  assert.equal(tap.decision, "approve");
  assert.equal(tap.code, "approval_required");
  assert.deepEqual(tap.approval.args, { x: 10, y: 20 });
  assert.equal(tap.approval.requiresWorkerSignature, true);
  assert.equal(tap.approval.permitSource, "worker");
  assert.equal(tap.approval.browserCallbackMayAuthorize, false);
  assert.equal("permit" in tap.approval, false);
  assert.equal("signature" in tap.approval, false);

  for (const [toolId, args] of [
    ["device.open_app", { packageName: "com.google.android.youtube" }],
    ["device.swipe", { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 300 }],
  ]) {
    assert.equal(decide({ toolId, args }).decision, "approve", toolId);
  }
});

test("identity is checked before any tool decision", () => {
  assert.equal(decide({ identity: null, toolId: "web.read", args: { url: "https://example.com/" } }).code, "authentication_required");
  assert.equal(decide({ identity: { ...owner, email_verified: false }, toolId: "web.read", args: { url: "https://example.com/" } }).code, "authentication_required");
  assert.equal(decide({ identity: { sub: "" }, toolId: "device.screenshot" }).code, "authentication_required");
});

test("owner-only tools refuse another account and a missing owner setting", () => {
  for (const [toolId, args] of [
    ["device.screenshot", {}],
    ["web.read", { url: "https://example.com/" }],
  ]) {
    const denied = decide({ identity: other, toolId, args });
    assert.equal(denied.allowed, false, toolId);
    assert.equal(denied.code, "owner_required", toolId);
    assert.equal(denied.status, 403, toolId);

    const unconfigured = decide({ env: {}, toolId, args });
    assert.equal(unconfigured.code, "owner_not_configured", toolId);
    assert.equal(unconfigured.status, 503, toolId);
  }
});

test("skill grants narrow access and never widen it", () => {
  const url = { url: "https://example.com/" };
  assert.equal(decide({ identity: owner, toolId: "web.read", args: url, grants: ["web.read"] }).allowed, true);
  assert.equal(decide({ identity: other, toolId: "web.read", args: url, grants: ["web.read"] }).code, "owner_required");
  assert.equal(decide({ identity: owner, toolId: "web.read", args: url, grants: [] }).code, "grant_missing");
  assert.equal(decide({ identity: owner, toolId: "web.read", args: url, grants: ["github.read"] }).code, "grant_missing");
  assert.equal(decide({ identity: owner, toolId: "web.read", args: url, grants: [42, {}, "__proto__"] }).code, "grant_missing");
  assert.equal(decide({ identity: owner, toolId: "github.read", grants: [] }).code, "grant_missing");
  assert.equal(decide({ identity: owner, toolId: "github.read", grants: ["github.read"] }).allowed, true);
  // Unknown grant names cannot add a tool.
  const widened = decide({ identity: owner, toolId: "web.read", args: url, grants: ["web.read", "device.tap"] });
  assert.equal(widened.allowed, true);
  // Phone tools are not grant-based: the owner check and approval still apply.
  assert.equal(decide({ toolId: "device.tap", args: { x: 1, y: 2 }, grants: [] }).decision, "approve");
});

test("disabled tools are refused before arguments or approval", () => {
  for (const toolId of ["workspace.read_file", "workspace.write_file", "workspace.run_command", "device.list_devices", "device.battery"]) {
    const result = decide({ toolId, args: { path: "notes.md", program: "git", args: ["status"], serial: "ABC123" } });
    assert.equal(result.allowed, false, toolId);
    assert.equal(result.code, "tool_disabled", toolId);
    assert.equal(result.status, 503, toolId);
  }
});

test("arguments are validated before a call can be approved", () => {
  assert.equal(decide({ toolId: "device.tap", args: { x: -1, y: 2 } }).code, "invalid_arguments");
  assert.equal(decide({ toolId: "device.tap", args: { x: 1 } }).code, "invalid_arguments");
  assert.equal(decide({ toolId: "device.open_app", args: { packageName: "bad name" } }).code, "invalid_arguments");
  assert.equal(decide({ toolId: "web.read", args: { url: "http://example.com/" } }).code, "invalid_arguments");
  assert.equal(decide({ toolId: "device.tap", args: { x: 1, y: 2, risk: "read" } }).code, "invalid_arguments");
});

test("a model-supplied risk is ignored", () => {
  const claimed = decide({ toolId: "device.tap", args: { x: 1, y: 2 }, claimedRisk: "read" });
  assert.equal(claimed.decision, "approve");
  const claimedSafe = decide({ toolId: "workspace.run_command", args: { program: "git", args: ["status"] }, claimedRisk: "read" });
  assert.equal(claimedSafe.decision, "deny");
  assert.equal(claimedSafe.code, "tool_disabled");
});

test("restricted Composio calls keep the GitHub read-only rule", () => {
  const read = decide({ toolId: "mcp.composio.multi_execute_tool", args: { tools: [{ tool_slug: "GITHUB_MCP_GET_ME" }] } });
  assert.equal(read.decision, "approve");
  const write = decide({ toolId: "mcp.composio.multi_execute_tool", args: { tools: [{ tool_slug: "GITHUB_MCP_ISSUE_WRITE" }] } });
  assert.equal(write.allowed, false);
  assert.equal(write.code, "restricted_action");
  const mixed = decide({ toolId: "mcp.composio.multi_execute_tool", args: { tools: [{ tool_slug: "GITHUB_MCP_GET_ME" }, { tool_slug: "GITHUB_MCP_DELETE_REPOSITORY" }] } });
  assert.equal(mixed.code, "restricted_action");
  const malformed = decide({ toolId: "mcp.composio.multi_execute_tool", args: { tools: [{}] } });
  assert.equal(malformed.code, "restricted_action");
  assert.equal(decide({ toolId: "mcp.composio.multi_execute_tool", args: { tools: [{ tool_slug: "GITHUB_MCP_GET_AND_DELETE" }] } }).code, "restricted_action", "GET-like names do not inherit read permission");
});

test("turn limits stop extra calls before they run", () => {
  assert.equal(decide({ toolId: "device.tap", args: { x: 1, y: 2 }, counters: { toolCalls: MAX_TOOL_CALLS_PER_TURN, deviceActions: 0 } }).code, "tool_limit");
  assert.equal(decide({ toolId: "device.tap", args: { x: 1, y: 2 }, counters: { toolCalls: 0, deviceActions: MAX_DEVICE_ACTIONS_PER_TURN } }).code, "device_limit");
  assert.equal(decide({ toolId: "web.read", args: { url: "https://example.com/" }, counters: { toolCalls: 0, deviceActions: MAX_DEVICE_ACTIONS_PER_TURN } }).allowed, true);
  assert.equal(decide({ toolId: "web.read", args: { url: "https://example.com/" }, counters: { toolCalls: "6" } }).allowed, true, "bad counters cannot lock a user out");
});

test("unknown tools and invalid grant lists fail closed", () => {
  assert.equal(decide({ toolId: "device.shell", args: {} }).code, "unknown_tool");
  assert.equal(decide({ toolId: "__proto__", args: {} }).code, "unknown_tool");
  assert.equal(decide({ toolId: "web.read", args: { url: "https://example.com/" }, grants: "web.read" }).code, "invalid_grants");
});

test("the unified path is off unless the exact Worker flag is set", () => {
  assert.equal(isUnifiedAgentEnabled(undefined), false);
  assert.equal(isUnifiedAgentEnabled({}), false);
  assert.equal(isUnifiedAgentEnabled({ ULTRON_UNIFIED_AGENT: "0" }), false);
  assert.equal(isUnifiedAgentEnabled({ ULTRON_UNIFIED_AGENT: "yes" }), false);
  assert.equal(isUnifiedAgentEnabled({ ULTRON_UNIFIED_AGENT: "on" }), false);
  assert.equal(isUnifiedAgentEnabled({ ULTRON_UNIFIED_AGENT: true }), false);
  assert.equal(isUnifiedAgentEnabled({ ULTRON_UNIFIED_AGENT: "1" }), true);
  assert.equal(isUnifiedAgentEnabled({ ULTRON_UNIFIED_AGENT: "true" }), true);
  assert.equal(executionMode({}), "legacy");
  assert.equal(executionMode({ ULTRON_UNIFIED_AGENT: "1" }), "unified");
});
