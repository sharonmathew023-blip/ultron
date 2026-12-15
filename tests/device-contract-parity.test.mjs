// Run with:  node --test tests/device-contract-parity.test.mjs
// The browser, the Worker and the local agent each keep a copy of the device action
// contract. This test fails when the copies drift apart.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEVICE_ACTIONS,
  DEVICE_ACTION_NAMES,
  DEVICE_PACKAGE_NAME_RE,
  deviceActionDeclarations,
} from "../device-bridge.js";
import {
  DEVICE_ACTION_SPECS,
  DEVICE_COORD_MAX,
  DEVICE_PACKAGE_RE,
  DEVICE_SWIPE_MS,
  DEVICE_TOOL_DECLARATIONS,
} from "../worker.js";

const workerName = (name) => "device_" + name;

test("the Worker and device-bridge action names match", () => {
  const workerNames = Object.keys(DEVICE_ACTION_SPECS).sort();
  const bridgeNames = DEVICE_ACTION_NAMES.map(workerName).sort();
  assert.deepEqual(workerNames, bridgeNames);
});

test("every action has the same arguments, required fields and ranges", () => {
  for (const name of DEVICE_ACTION_NAMES) {
    const worker = DEVICE_ACTION_SPECS[workerName(name)];
    const bridge = DEVICE_ACTIONS[name];

    assert.ok(worker, "the Worker knows " + workerName(name));
    assert.deepEqual(Object.keys(worker.params).sort(), Object.keys(bridge.params).sort(), name);

    for (const key of Object.keys(bridge.params)) {
      const bridgeParam = bridge.params[key];
      const workerKind = worker.params[key];
      if (bridgeParam.kind === "package") {
        assert.equal(workerKind, "package", name + "." + key);
        continue;
      }
      assert.equal(bridgeParam.kind, "int", name + "." + key);
      if (key === "durationMs") {
        assert.equal(workerKind, "duration", name + "." + key);
        assert.equal(bridgeParam.min, DEVICE_SWIPE_MS.min, name + "." + key);
        assert.equal(bridgeParam.max, DEVICE_SWIPE_MS.max, name + "." + key);
      } else {
        assert.equal(workerKind, "coord", name + "." + key);
        assert.equal(bridgeParam.min, 0, name + "." + key);
        assert.equal(bridgeParam.max, DEVICE_COORD_MAX, name + "." + key);
      }
    }
  }
});

test("the package name rule is the same in the Worker and device-bridge", () => {
  assert.equal(DEVICE_PACKAGE_RE.source, DEVICE_PACKAGE_NAME_RE.source);
  assert.equal(DEVICE_PACKAGE_RE.flags, DEVICE_PACKAGE_NAME_RE.flags);
});

test("Gemini declarations list the same actions, types and required fields", () => {
  const bridgeDeclarations = deviceActionDeclarations();
  assert.deepEqual(
    DEVICE_TOOL_DECLARATIONS.map((declaration) => declaration.name).sort(),
    bridgeDeclarations.map((declaration) => declaration.name).sort()
  );

  const bridgeByName = new Map(bridgeDeclarations.map((declaration) => [declaration.name, declaration]));
  for (const worker of DEVICE_TOOL_DECLARATIONS) {
    const bridge = bridgeByName.get(worker.name);
    assert.ok(bridge, worker.name);
    assert.deepEqual([...worker.parameters.required].sort(), [...bridge.parameters.required].sort(), worker.name);
    for (const key of Object.keys(worker.parameters.properties)) {
      assert.equal(worker.parameters.properties[key].type, bridge.parameters.properties[key].type, worker.name + "." + key);
    }
  }
});
