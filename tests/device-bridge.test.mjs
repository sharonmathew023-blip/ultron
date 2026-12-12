// Run with:  node --test tests/device-bridge.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEVICE_ACTIONS, DEVICE_ACTION_NAMES, isDeviceAction, isValidSerial,
  validateDeviceAction, buildAdbCommands, validateDeviceActionResult, runDeviceAction,
  deviceActionDeclarations, DEVICE_BRIDGE_PROTOCOL_VERSION,
} from "../device-bridge.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

function fakeExec(handler) {
  const calls = [];
  const exec = async (argv) => {
    calls.push(argv);
    return handler ? handler(argv, calls.length - 1) : { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" };
  };
  exec.calls = calls;
  return exec;
}

test("action registry is frozen, named and described", () => {
  assert.ok(Object.isFrozen(DEVICE_ACTIONS));
  assert.deepEqual(DEVICE_ACTION_NAMES, ["open_app", "screenshot", "tap", "swipe"]);
  for (const name of DEVICE_ACTION_NAMES) {
    assert.ok(isDeviceAction(name), name);
    assert.ok(DEVICE_ACTIONS[name].description.length > 10, name);
    assert.deepEqual(DEVICE_ACTIONS[name].params, Object.freeze(DEVICE_ACTIONS[name].params), name);
  }
  assert.equal(isValidSerial("A1B2C3"), true);
  assert.equal(isValidSerial("a b"), false);
  assert.equal(DEVICE_BRIDGE_PROTOCOL_VERSION, 1);
});

test("unknown and inherited names are refused", () => {
  for (const name of ["shell", "exec", "pull", "open", "__proto__", "constructor", "toString", "", null, undefined, 7, {}]) {
    assert.equal(isDeviceAction(name), false, String(name));
    assert.equal(validateDeviceAction(name, {}).ok, false, String(name));
    assert.equal(buildAdbCommands(name, {}).ok, false, String(name));
    assert.equal(validateDeviceActionResult(name, { action: name, ok: true, exitCode: 0 }).ok, false, String(name));
  }
});

test("arguments must match the action schema exactly", () => {
  assert.equal(validateDeviceAction("tap", { x: 10, y: 20 }).ok, true);
  assert.equal(validateDeviceAction("tap", { x: 10 }).ok, false);
  assert.equal(validateDeviceAction("tap", { x: 10, y: 20, extra: 1 }).ok, false);
  assert.equal(validateDeviceAction("tap", { x: 10, y: 20, shell: "id" }).ok, false);
  assert.equal(validateDeviceAction("tap", ["10", "20"]).ok, false);
  assert.equal(validateDeviceAction("tap", "10 20").ok, false);
  assert.equal(validateDeviceAction("screenshot", undefined).ok, true);
  assert.equal(validateDeviceAction("screenshot", {}).ok, true);
  assert.equal(validateDeviceAction("screenshot", { path: "/sdcard/x" }).ok, false);
});

test("package names reject shell shapes and bad segments", () => {
  for (const value of ["com.google.android.youtube", "com.termux", "a.b1_c.d"]) {
    assert.equal(validateDeviceAction("open_app", { packageName: value }).ok, true, value);
  }
  const attacks = [
    "com.foo; id", "com.foo && id", "com.foo | id", "com.foo\nid", "com.foo id",
    "$(id)", "`id`", "com", "com.", ".com", "com..foo", "1com.foo", "com.foo bar",
    "com.foo/../x", "-n", "a".repeat(200), "", " com.foo",
  ];
  for (const value of attacks) {
    assert.equal(validateDeviceAction("open_app", { packageName: value }).ok, false, JSON.stringify(value));
  }
});

test("coordinates and durations are range checked", () => {
  const bad = [
    ["tap", { x: -1, y: 0 }], ["tap", { x: 0, y: 10_001 }], ["tap", { x: 1.5, y: 0 }],
    ["tap", { x: "10", y: 10 }], ["tap", { x: NaN, y: 10 }], ["tap", { x: Infinity, y: 10 }],
    ["swipe", { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 10 }],
    ["swipe", { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 5000 }],
    ["swipe", { x1: 0, y1: 0, x2: 10, y2: 10, durationMs: "300" }],
  ];
  for (const [name, args] of bad) {
    assert.equal(validateDeviceAction(name, args).ok, false, name + " " + JSON.stringify(args));
  }
  assert.equal(validateDeviceAction("swipe", { x1: 0, y1: 0, x2: 1080, y2: 2400, durationMs: 300 }).ok, true);
});

test("open_app builds the launcher command", () => {
  const built = buildAdbCommands("open_app", { packageName: "com.google.android.youtube" });
  assert.equal(built.ok, true);
  assert.deepEqual(built.tasks, [{
    step: "launch",
    argv: ["shell", "monkey", "-p", "com.google.android.youtube", "-c", "android.intent.category.LAUNCHER", "1"],
  }]);
});

test("tap and swipe build exact argument arrays", () => {
  assert.deepEqual(buildAdbCommands("tap", { x: 540, y: 1200 }).tasks[0].argv, ["shell", "input", "tap", "540", "1200"]);
  assert.deepEqual(
    buildAdbCommands("swipe", { x1: 540, y1: 1800, x2: 540, y2: 600, durationMs: 250 }).tasks[0].argv,
    ["shell", "input", "swipe", "540", "1800", "540", "600", "250"],
  );
});

test("screenshot writes one file, reads the bytes and cleans up", () => {
  const tasks = buildAdbCommands("screenshot", {}).tasks;
  assert.deepEqual(tasks.map((t) => t.step), ["capture", "read", "clean"]);
  assert.deepEqual(tasks[0].argv, ["shell", "screencap", "-p", "/data/local/tmp/ultron-screen.png"]);
  assert.deepEqual(tasks[1].argv, ["exec-out", "cat", "/data/local/tmp/ultron-screen.png"]);
  assert.equal(tasks[1].capture, "binary");
  assert.equal(tasks[2].cleanup, true);
});

test("a serial becomes a -s prefix and bad serials are refused", () => {
  assert.deepEqual(buildAdbCommands("tap", { x: 1, y: 2 }, { serial: "A1B2C3" }).tasks[0].argv, ["-s", "A1B2C3", "shell", "input", "tap", "1", "2"]);
  for (const serial of ["a b", "a;id", "$(id)", "a\nb", "a".repeat(65), 7]) {
    assert.equal(buildAdbCommands("tap", { x: 1, y: 2 }, { serial }).ok, false, String(serial));
  }
});

test("a fake exec runs the action and sees one clean command", async () => {
  const exec = fakeExec();
  const result = await runDeviceAction("tap", { x: 10, y: 20 }, exec);
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { action: "tap", ok: true, exitCode: 0 });
  assert.deepEqual(exec.calls, [["shell", "input", "tap", "10", "20"]]);
});

test("a failed step stops the action and hides device text", async () => {
  const exec = fakeExec(() => ({ exitCode: 1, stdout: "", stderr: "error: device offline" }));
  const result = await runDeviceAction("open_app", { packageName: "com.termux" }, exec);
  assert.equal(result.ok, false);
  assert.match(result.error, /exit code 1/);
  assert.equal(result.error.includes("offline"), false);
});

test("a runner that throws or returns junk is refused", async () => {
  assert.equal((await runDeviceAction("tap", { x: 1, y: 2 }, null)).ok, false);
  assert.equal((await runDeviceAction("tap", { x: 1, y: 2 }, async () => { throw new Error("boom"); })).ok, false);
  assert.equal((await runDeviceAction("tap", { x: 1, y: 2 }, async () => ({ stdout: "" }))).ok, false);
  assert.equal((await runDeviceAction("tap", { x: 1, y: 2 }, async () => "ok")).ok, false);
});

test("screenshot returns a PNG only when the bytes are a PNG", async () => {
  const good = fakeExec((argv) => ({ exitCode: 0, stdout: argv[0] === "exec-out" ? PNG : Buffer.alloc(0) }));
  const result = await runDeviceAction("screenshot", {}, good);
  assert.equal(result.ok, true);
  assert.equal(result.result.pngBase64, PNG.toString("base64"));
  assert.equal(good.calls.length, 3);

  const bad = fakeExec((argv) => ({ exitCode: 0, stdout: argv[0] === "exec-out" ? Buffer.from("not a png") : Buffer.alloc(0) }));
  assert.equal((await runDeviceAction("screenshot", {}, bad)).ok, false);

  const empty = fakeExec(() => ({ exitCode: 0, stdout: Buffer.alloc(0) }));
  assert.equal((await runDeviceAction("screenshot", {}, empty)).ok, false);

  const huge = fakeExec((argv) => ({ exitCode: 0, stdout: argv[0] === "exec-out" ? Buffer.concat([PNG, Buffer.alloc(9_000_000)]) : Buffer.alloc(0) }));
  assert.equal((await runDeviceAction("screenshot", {}, huge)).ok, false);
});

test("a failed cleanup does not fail a screenshot", async () => {
  const exec = fakeExec((argv, index) => {
    if (argv[0] === "exec-out") return { exitCode: 0, stdout: PNG };
    return { exitCode: index === 2 ? 1 : 0 };
  });
  assert.equal((await runDeviceAction("screenshot", {}, exec)).ok, true);
});

test("cleanup still runs when the screenshot read fails", async () => {
  const exec = fakeExec((argv) => (argv[0] === "exec-out" ? { exitCode: 1 } : { exitCode: 0 }));
  const result = await runDeviceAction("screenshot", {}, exec);
  assert.equal(result.ok, false);
  assert.deepEqual(exec.calls.map((argv) => argv[0]), ["shell", "exec-out", "shell"]);
  assert.deepEqual(exec.calls[2].slice(-3), ["rm", "-f", "/data/local/tmp/ultron-screen.png"]);
});

test("action results are validated and rebuilt", () => {
  assert.deepEqual(
    validateDeviceActionResult("tap", { action: "tap", ok: true, exitCode: 0 }).value,
    { action: "tap", ok: true, exitCode: 0 },
  );
  assert.equal(validateDeviceActionResult("tap", { action: "tap", ok: true, exitCode: 1 }).ok, false);
  assert.equal(validateDeviceActionResult("tap", { action: "swipe", ok: true, exitCode: 0 }).ok, false);
  assert.equal(validateDeviceActionResult("tap", { action: "tap", ok: true, exitCode: 0, note: "x" }).ok, false);
  assert.equal(validateDeviceActionResult("screenshot", { action: "screenshot", ok: true, pngBase64: "AAAA" }).ok, false);
  assert.equal(validateDeviceActionResult("screenshot", { action: "screenshot", ok: true, pngBase64: "not base64!" }).ok, false);
  assert.equal(validateDeviceActionResult("screenshot", { action: "screenshot", ok: true, pngBase64: PNG.toString("base64") }).ok, true);
  for (const junk of [null, undefined, "x", 7, []]) {
    assert.equal(validateDeviceActionResult("tap", junk).ok, false);
  }
});

test("declarations name only registry actions", () => {
  const declarations = deviceActionDeclarations();
  assert.deepEqual(declarations.map((d) => d.name), ["device_open_app", "device_screenshot", "device_tap", "device_swipe"]);
  const byName = Object.fromEntries(declarations.map((d) => [d.name, d]));
  assert.deepEqual(byName.device_open_app.parameters.properties.packageName, { type: "STRING" });
  assert.deepEqual(byName.device_tap.parameters, { type: "OBJECT", properties: { x: { type: "INTEGER" }, y: { type: "INTEGER" } }, required: ["x", "y"] });
  assert.deepEqual(byName.device_screenshot.parameters.required, []);
});
