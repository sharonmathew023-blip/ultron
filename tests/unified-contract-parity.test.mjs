// Run with:  node --test tests/unified-contract-parity.test.mjs
// The canonical registry must agree with the copies that still run the old paths:
// worker.js, device-bridge.js and the browser device-client.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {
  TOOL_REGISTRY, DEVICE_ACTION_TOOL_IDS, browserToolManifest, DEVICE_PACKAGE_RE,
} from "../tool-registry.js";
import {
  DEVICE_ACTION_SPECS, DEVICE_COORD_MAX as WORKER_COORD_MAX,
  DEVICE_SWIPE_MS as WORKER_SWIPE_MS, DEVICE_PACKAGE_RE as WORKER_PACKAGE_RE,
  DEVICE_TOOL_DECLARATIONS,
} from "../worker.js";
import {
  DEVICE_ACTIONS, DEVICE_ACTION_NAMES, DEVICE_PACKAGE_NAME_RE, deviceActionDeclarations,
} from "../device-bridge.js";
import { DEVICE_TOOLS } from "../device-registry.js";

const clientSource = fs.readFileSync(new URL("../device-client.js", import.meta.url), "utf8");

function loadBrowserClient() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(clientSource, context);
  return context.window.ULTRONDeviceClient;
}

test("registry phone actions match the Worker declarations and ranges", () => {
  assert.deepEqual(
    DEVICE_ACTION_TOOL_IDS.map((id) => TOOL_REGISTRY[id].declaration).sort(),
    Object.keys(DEVICE_ACTION_SPECS).sort()
  );

  for (const id of DEVICE_ACTION_TOOL_IDS) {
    const tool = TOOL_REGISTRY[id];
    const declName = tool.declaration;
    const worker = DEVICE_ACTION_SPECS[declName];
    assert.ok(worker, declName);
    assert.deepEqual(Object.keys(tool.params).sort(), Object.keys(worker.params).sort(), declName);

    for (const key of Object.keys(tool.params)) {
      const spec = tool.params[key];
      const workerKind = worker.params[key];
      if (spec.kind === "package") {
        assert.equal(workerKind, "package", declName + "." + key);
      } else if (key === "durationMs") {
        assert.equal(workerKind, "duration", declName + "." + key);
        assert.equal(spec.min, WORKER_SWIPE_MS.min, declName + "." + key);
        assert.equal(spec.max, WORKER_SWIPE_MS.max, declName + "." + key);
      } else {
        assert.equal(workerKind, "coord", declName + "." + key);
        assert.equal(spec.min, 0, declName + "." + key);
        assert.equal(spec.max, WORKER_COORD_MAX, declName + "." + key);
      }
    }
  }
  assert.equal(DEVICE_PACKAGE_RE.source, WORKER_PACKAGE_RE.source);
});

test("registry Gemini declarations match the Worker declarations", () => {
  const byName = new Map(DEVICE_TOOL_DECLARATIONS.map((declaration) => [declaration.name, declaration]));
  for (const id of DEVICE_ACTION_TOOL_IDS) {
    const tool = TOOL_REGISTRY[id];
    const worker = byName.get(tool.declaration);
    assert.ok(worker, tool.declaration);
    assert.deepEqual([...worker.parameters.required].sort(), [...tool.declarationParameters.required].sort(), tool.declaration);
    for (const key of Object.keys(tool.declarationParameters.properties)) {
      assert.equal(worker.parameters.properties[key].type, tool.declarationParameters.properties[key].type, tool.declaration + "." + key);
    }
  }
});

test("registry phone actions match device-bridge.js", () => {
  const bridgeNames = Object.values(TOOL_REGISTRY)
    .filter((tool) => tool.family === "device_action")
    .map((tool) => tool.bridgeName)
    .sort();
  assert.deepEqual(bridgeNames, [...DEVICE_ACTION_NAMES].sort());

  for (const id of DEVICE_ACTION_TOOL_IDS) {
    const tool = TOOL_REGISTRY[id];
    const bridge = DEVICE_ACTIONS[tool.bridgeName];
    assert.ok(bridge, tool.bridgeName);
    assert.deepEqual(Object.keys(tool.params).sort(), Object.keys(bridge.params).sort(), tool.bridgeName);
    for (const key of Object.keys(tool.params)) {
      const spec = tool.params[key];
      const bridgeParam = bridge.params[key];
      if (spec.kind === "package") {
        assert.equal(bridgeParam.kind, "package", tool.bridgeName + "." + key);
      } else {
        assert.equal(bridgeParam.kind, "int", tool.bridgeName + "." + key);
        assert.equal(bridgeParam.min, spec.min, tool.bridgeName + "." + key);
        assert.equal(bridgeParam.max, spec.max, tool.bridgeName + "." + key);
      }
    }
  }

  const registryDeclarations = toDeclarationMap();
  for (const declaration of deviceActionDeclarations()) {
    const mine = registryDeclarations.get(declaration.name);
    assert.ok(mine, declaration.name);
    assert.deepEqual([...declaration.parameters.required].sort(), [...mine.parameters.required].sort(), declaration.name);
  }
});

test("browser device-client definitions match the canonical registry", () => {
  const client = loadBrowserClient();
  const manifest = browserToolManifest();
  assert.deepEqual([...client.ACTION_NAMES], manifest.actions.map((action) => action.bridgeName));
  assert.equal(client.COORD_MAX, manifest.coordMax);
  assert.deepEqual({ min: client.SWIPE_MS.min, max: client.SWIPE_MS.max }, manifest.swipeMs);
  assert.equal(client.PACKAGE_RE.source, manifest.packagePattern);

  const clientArgs = {
    open_app: ["packageName"],
    screenshot: [],
    tap: ["x", "y"],
    swipe: ["x1", "y1", "x2", "y2", "durationMs"],
  };
  for (const action of manifest.actions) {
    assert.deepEqual(action.args, clientArgs[action.bridgeName], action.bridgeName);
  }
});

test("phone read tool names match the existing device-registry module", () => {
  const registryNames = Object.values(TOOL_REGISTRY)
    .filter((tool) => tool.family === "device_read")
    .map((tool) => tool.bridgeName)
    .sort();
  assert.deepEqual(registryNames, ["battery", "cpu", "device_info", "list_devices", "memory", "storage"].sort());
  for (const name of Object.keys(DEVICE_TOOLS)) {
    assert.ok(registryNames.includes(name), name);
  }
  assert.equal(DEVICE_PACKAGE_NAME_RE.source, browserToolManifest().packagePattern);
});

function toDeclarationMap() {
  const names = new Map();
  for (const id of DEVICE_ACTION_TOOL_IDS) {
    const tool = TOOL_REGISTRY[id];
    names.set(tool.declaration, {
      name: tool.declaration,
      parameters: tool.declarationParameters,
    });
  }
  return names;
}
