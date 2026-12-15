// Run with:  node --test tests/tool-registry.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  TOOL_REGISTRY, TOOL_IDS, TOOL_TARGETS, RISK_LEVELS,
  DEVICE_ACTION_TOOL_IDS, DEVICE_READ_TOOL_IDS,
  DEVICE_COORD_MAX, DEVICE_SWIPE_MS, DEVICE_PACKAGE_RE,
  getTool, isKnownTool, validateToolCall, toolDeclarations, browserToolManifest,
  COMPOSIO_READ_TOOL_ALLOWLIST, isReviewedComposioReadTool,
} from "../tool-registry.js";
import { DEVICE_TOOLS } from "../device-registry.js";

const source = fs.readFileSync(new URL("../tool-registry.js", import.meta.url), "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const targets = Object.values(TOOL_TARGETS);

test("every tool has a unique id, target, risk and schema", () => {
  assert.ok(Object.isFrozen(TOOL_REGISTRY));
  const declarations = new Set();
  for (const id of TOOL_IDS) {
    const tool = TOOL_REGISTRY[id];
    assert.ok(Object.isFrozen(tool), id);
    assert.equal(tool.id, id, id);
    assert.equal(isKnownTool(id), true, id);
    assert.ok(targets.includes(tool.target), id + " target");
    assert.ok(RISK_LEVELS.includes(tool.risk), id + " risk");
    assert.ok(tool.description.length > 10, id + " description");
    assert.equal(typeof tool.enabled, "boolean", id + " enabled");
    assert.ok(Object.isFrozen(tool.params), id + " params");
    assert.ok(!declarations.has(tool.declaration), "declaration collision: " + tool.declaration);
    declarations.add(tool.declaration);
    assert.equal(typeof tool.validate, "function", id + " validate");
    assert.equal(tool.execute, undefined, id + " must not carry an executor");
  }
});

test("unknown, inherited and prototype tool ids are refused", () => {
  for (const id of ["shell", "exec", "device.shell", "__proto__", "constructor", "toString", "", null, undefined, 7, {}]) {
    assert.equal(isKnownTool(id), false, String(id));
    assert.equal(getTool(id), null, String(id));
    assert.equal(validateToolCall(id, {}).ok, false, String(id));
  }
});

test("phone action arguments match the bridge ranges exactly", () => {
  assert.deepEqual(DEVICE_ACTION_TOOL_IDS, ["device.open_app", "device.screenshot", "device.tap", "device.swipe"]);
  assert.equal(validateToolCall("device.tap", { x: 0, y: 10_000 }).ok, true);
  assert.equal(validateToolCall("device.tap", { x: -1, y: 10 }).ok, false);
  assert.equal(validateToolCall("device.tap", { x: 1.5, y: 10 }).ok, false);
  assert.equal(validateToolCall("device.tap", { x: "1", y: 10 }).ok, false);
  assert.equal(validateToolCall("device.tap", { x: 1 }).ok, false);
  assert.equal(validateToolCall("device.tap", { x: 1, y: 2, extra: 3 }).ok, false);
  assert.equal(validateToolCall("device.tap", ["1", "2"]).ok, false);
  assert.equal(validateToolCall("device.screenshot", {}).ok, true);
  assert.equal(validateToolCall("device.screenshot", { png: "x" }).ok, false);
  assert.equal(validateToolCall("device.open_app", { packageName: "com.google.android.youtube" }).ok, true);
  assert.equal(validateToolCall("device.open_app", { packageName: "youtube" }).ok, false);
  assert.equal(validateToolCall("device.open_app", { packageName: "com.x; rm -rf /" }).ok, false);
  assert.equal(validateToolCall("device.swipe", { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: DEVICE_SWIPE_MS.min }).ok, true);
  assert.equal(validateToolCall("device.swipe", { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: DEVICE_SWIPE_MS.max + 1 }).ok, false);
  for (const key of ["x", "y", "x1", "y1", "x2", "y2"]) {
    assert.equal(getTool("device.tap").params[key] || getTool("device.swipe").params[key] ? true : false, true, key);
  }
  assert.equal(getTool("device.tap").params.x.max, DEVICE_COORD_MAX);
});

test("clean arguments contain declared fields only", () => {
  const checked = validateToolCall("device.tap", { x: 5, y: 6, shell: "id" });
  assert.equal(checked.ok, false);
  const good = validateToolCall("device.tap", { x: 5, y: 6 });
  assert.deepEqual(good.args, { x: 5, y: 6 });
  assert.equal(good.risk, "destructive");
  assert.equal(good.toolId, "device.tap");
});

test("every phone diagnostic is defined and wired to the existing registry names", () => {
  assert.deepEqual(
    [...DEVICE_READ_TOOL_IDS]
      .filter((id) => id !== "device.list_devices")
      .map((id) => TOOL_REGISTRY[id].bridgeName)
      .sort(),
    Object.keys(DEVICE_TOOLS).sort()
  );
  for (const id of DEVICE_READ_TOOL_IDS) {
    assert.equal(getTool(id).enabled, false, id + " waits for its executor");
    assert.ok(Object.keys(getTool(id).params).length <= 1, id);
  }
});

test("workspace tools are defined but disabled, and no shell executor exists", () => {
  for (const id of ["workspace.list_dir", "workspace.read_file", "workspace.write_file", "workspace.run_command"]) {
    assert.ok(getTool(id), id);
    assert.equal(getTool(id).enabled, false, id);
  }
  assert.equal(getTool("workspace.run_command").risk, "restricted");
  assert.equal(validateToolCall("workspace.run_command", { program: "git", args: ["status"] }).ok, true);
  assert.equal(validateToolCall("workspace.run_command", { program: "git", args: "status" }).ok, false);
  assert.equal(validateToolCall("workspace.run_command", { program: "sh -c rm -rf /", args: [] }).ok, true, "program text is checked by the local allowlist, not here");
  assert.equal(validateToolCall("workspace.read_file", { path: "../../etc/passwd" }).ok, false);
  assert.equal(validateToolCall("workspace.read_file", { path: "/etc/passwd" }).ok, false);
  assert.equal(validateToolCall("workspace.read_file", { path: "notes/today.md" }).ok, true);
  for (const banned of ["child_process", "spawn(", "exec(", "execSync", "eval(", "new Function"]) {
    assert.equal(code.includes(banned), false, "tool-registry.js must not contain " + banned);
  }
});

test("web and URL arguments are limited to HTTPS", () => {
  assert.equal(validateToolCall("web.read", { url: "https://example.com/page" }).ok, true);
  assert.equal(validateToolCall("web.read", { url: "http://example.com/page" }).ok, false);
  assert.equal(validateToolCall("web.read", { url: "file:///etc/passwd" }).ok, false);
  assert.equal(validateToolCall("web.read", { url: "https://example.com/" + "a".repeat(2100) }).ok, false);
  assert.equal(validateToolCall("web.read", {}).ok, false);
});

test("MCP meta-tool shapes are checked without allowing huge payloads", () => {
  assert.equal(validateToolCall("mcp.composio.multi_execute_tool", { tools: [{ tool_slug: "GITHUB_MCP_GET_ME" }] }).ok, true);
  assert.equal(validateToolCall("mcp.composio.multi_execute_tool", { tools: [] }).ok, false);
  assert.equal(validateToolCall("mcp.composio.multi_execute_tool", { tools: "GITHUB_GET_ME" }).ok, false);
  assert.equal(validateToolCall("mcp.composio.search_tools", {}).ok, true);
  assert.equal(validateToolCall("mcp.composio.search_tools", { queries: "github" }).ok, false);
  assert.equal(validateToolCall("mcp.composio.get_tool_schemas", { session_id: "s".repeat(201) }).ok, false);
  assert.equal(validateToolCall("mcp.composio.get_tool_schemas", { session_id: "abc" }).ok, true);
  const huge = { tools: [{ tool_slug: "GITHUB_MCP_GET_ME", blob: "x".repeat(40_000) }] };
  assert.equal(validateToolCall("mcp.composio.multi_execute_tool", huge).ok, false);
});

test("Composio read permission is an exact reviewed slug allowlist", () => {
  assert.ok(COMPOSIO_READ_TOOL_ALLOWLIST.length > 0);
  for (const slug of COMPOSIO_READ_TOOL_ALLOWLIST) assert.equal(isReviewedComposioReadTool(slug), true, slug);
  for (const slug of ["GITHUB_MCP_ISSUE_WRITE", "GITHUB_MCP_GET_AND_DELETE", "GITHUB_GET_ME", "github_mcp_get_me", "GITHUB_MCP_UNKNOWN_READ"]) {
    assert.equal(isReviewedComposioReadTool(slug), false, slug);
  }
});

test("Gemini declarations list enabled tools with required fields and types", () => {
  const declarations = toolDeclarations();
  const names = declarations.map((entry) => entry.name);
  assert.ok(names.includes("device_tap"));
  assert.ok(names.includes("OPEN_PUBLIC_WEBPAGE"));
  assert.ok(!names.includes("workspace_read_file"), "disabled tools are not declared");
  assert.ok(!names.includes("device_list_devices"), "disabled tools are not declared");
  assert.equal(new Set(names).size, names.length);
  const tap = declarations.find((entry) => entry.name === "device_tap");
  assert.deepEqual([...tap.parameters.required].sort(), ["x", "y"]);
  assert.equal(tap.parameters.properties.x.type, "INTEGER");
  assert.deepEqual(toolDeclarations(["device.screenshot"])[0].parameters.required, []);
  assert.throws(() => toolDeclarations(["device.shell"]), /Unknown tool id/);
});

test("browser manifest is derived from the canonical registry", () => {
  const manifest = browserToolManifest();
  assert.deepEqual(manifest.actions.map((action) => action.bridgeName), ["open_app", "screenshot", "tap", "swipe"]);
  assert.deepEqual(manifest.actions.map((action) => action.name), ["device_open_app", "device_screenshot", "device_tap", "device_swipe"]);
  assert.deepEqual([...manifest.actions[2].args], ["x", "y"]);
  assert.equal(manifest.coordMax, DEVICE_COORD_MAX);
  assert.deepEqual(manifest.swipeMs, DEVICE_SWIPE_MS);
  assert.equal(manifest.packagePattern, DEVICE_PACKAGE_RE.source);
});
