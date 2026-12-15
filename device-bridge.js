// ULTRON Device Bridge: pure action contract and adb command builder (stage 2).
// Pure code: no network, no child_process, no storage, no secrets. The caller injects an
// exec function, so the same code runs in tests with a fake exec.
//
// Rules this file enforces:
//  - The model can only name an action from DEVICE_ACTIONS. It never writes a command.
//  - Arguments are numbers and one Android package name, all range-checked here.
//  - Command lines are built as argument arrays, never shell strings, so nothing to inject.
//  - Device output is untrusted. Only the fields defined here go back to the caller.

export const DEVICE_BRIDGE_PROTOCOL_VERSION = 1;

const MAX_PNG_BYTES = 8_000_000;
const SCREENSHOT_PATH = "/data/local/tmp/ultron-screen.png";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// A package name must have at least two segments, for example com.google.android.youtube.
export const DEVICE_PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}(\.[A-Za-z0-9_]{1,40}){1,6}$/;
const PACKAGE_NAME = DEVICE_PACKAGE_NAME_RE;
const SERIAL_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const int = (min, max) => ({ kind: "int", min, max });
const pkg = () => ({ kind: "package" });

// Screen coordinates stay well inside any real phone panel, which rejects typo values.
export const DEVICE_ACTIONS = Object.freeze({
  open_app: Object.freeze({
    description: "Open an installed app by its Android package name.",
    risk: "control",
    params: Object.freeze({ packageName: pkg() }),
  }),
  screenshot: Object.freeze({
    description: "Take one screenshot of the current screen and return it as a PNG.",
    risk: "read",
    params: Object.freeze({}),
  }),
  tap: Object.freeze({
    description: "Tap one point on the screen.",
    risk: "control",
    params: Object.freeze({ x: int(0, 10_000), y: int(0, 10_000) }),
  }),
  swipe: Object.freeze({
    description: "Swipe from one point to another over a set time.",
    risk: "control",
    params: Object.freeze({ x1: int(0, 10_000), y1: int(0, 10_000), x2: int(0, 10_000), y2: int(0, 10_000), durationMs: int(50, 3_000) }),
  }),
});

export const DEVICE_ACTION_NAMES = Object.freeze(Object.keys(DEVICE_ACTIONS));

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

export function isDeviceAction(name) {
  return typeof name === "string" && hasOwn(DEVICE_ACTIONS, name);
}

export function isValidSerial(serial) {
  return typeof serial === "string" && SERIAL_NAME.test(serial);
}

function checkParam(spec, value) {
  if (spec.kind === "int") {
    return Number.isInteger(value) && value >= spec.min && value <= spec.max;
  }
  return typeof value === "string" && PACKAGE_NAME.test(value);
}

// Checks one action call and returns a clean copy of the arguments.
export function validateDeviceAction(name, args) {
  if (!isDeviceAction(name)) return { ok: false, error: "Unknown device action." };
  const raw = args === undefined || args === null ? {} : args;
  if (!isPlainObject(raw)) return { ok: false, error: "Action arguments must be an object." };
  const params = DEVICE_ACTIONS[name].params;
  for (const key of Object.keys(raw)) {
    if (!hasOwn(params, key)) return { ok: false, error: "Unexpected action argument: " + key };
  }
  const clean = {};
  for (const key of Object.keys(params)) {
    if (!hasOwn(raw, key)) return { ok: false, error: "Missing action argument: " + key };
    if (!checkParam(params[key], raw[key])) return { ok: false, error: "Invalid value for action argument: " + key };
    clean[key] = raw[key];
  }
  return { ok: true, action: name, args: clean };
}

function serialPrefix(serial) {
  if (serial === undefined || serial === null || serial === "") return { ok: true, prefix: [] };
  if (!isValidSerial(serial)) return { ok: false, error: "Invalid device serial." };
  return { ok: true, prefix: ["-s", serial] };
}

// Builds the exact adb argument arrays for one validated action.
// A task has:  step      short name used in errors
//              argv      arguments after the "adb" program name
//              capture   "binary" when stdout carries the PNG bytes
//              cleanup   true when the task must run at the end even after a failure
export function buildAdbCommands(name, args, options = {}) {
  const checked = validateDeviceAction(name, args);
  if (!checked.ok) return checked;
  const serial = serialPrefix(isPlainObject(options) ? options.serial : "");
  if (!serial.ok) return serial;
  const a = checked.args;
  const task = (step, argv, extra = {}) => ({ step, argv: [...serial.prefix, ...argv], ...extra });

  if (name === "open_app") {
    return {
      ok: true,
      action: name,
      tasks: [task("launch", ["shell", "monkey", "-p", a.packageName, "-c", "android.intent.category.LAUNCHER", "1"])],
    };
  }
  if (name === "screenshot") {
    return {
      ok: true,
      action: name,
      tasks: [
        task("capture", ["shell", "screencap", "-p", SCREENSHOT_PATH]),
        task("read", ["exec-out", "cat", SCREENSHOT_PATH], { capture: "binary" }),
        task("clean", ["shell", "rm", "-f", SCREENSHOT_PATH], { cleanup: true }),
      ],
    };
  }
  if (name === "tap") {
    return { ok: true, action: name, tasks: [task("tap", ["shell", "input", "tap", String(a.x), String(a.y)])] };
  }
  return {
    ok: true,
    action: name,
    tasks: [
      task("swipe", ["shell", "input", "swipe", String(a.x1), String(a.y1), String(a.x2), String(a.y2), String(a.durationMs)]),
    ],
  };
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function isPng(bytes) {
  if (bytes.length < PNG_MAGIC.length) return false;
  return PNG_MAGIC.every((byte, index) => bytes[index] === byte);
}

// Rebuilds a clean action result from known fields only.
export function validateDeviceActionResult(name, result) {
  if (!isDeviceAction(name)) return { ok: false, error: "Unknown device action." };
  if (!isPlainObject(result)) return { ok: false, error: "Action result must be an object." };
  const expected = name === "screenshot" ? ["action", "ok", "pngBase64"] : ["action", "ok", "exitCode"];
  for (const key of Object.keys(result)) {
    if (!expected.includes(key)) return { ok: false, error: "Unexpected field in action result." };
  }
  for (const key of expected) {
    if (!hasOwn(result, key)) return { ok: false, error: "Missing field in action result: " + key };
  }
  if (result.action !== name) return { ok: false, error: "Action result names a different action." };
  if (result.ok !== true) return { ok: false, error: "Action result is not a success." };

  if (name === "screenshot") {
    const png = result.pngBase64;
    if (typeof png !== "string" || png.length < 16 || png.length % 4 !== 0 || !BASE64.test(png)) {
      return { ok: false, error: "Invalid screenshot data." };
    }
    const bytes = (png.length / 4) * 3 - (png.endsWith("==") ? 2 : png.endsWith("=") ? 1 : 0);
    if (bytes > MAX_PNG_BYTES) return { ok: false, error: "Screenshot is too large." };
    return { ok: true, value: { action: name, ok: true, pngBase64: png } };
  }

  if (result.exitCode !== 0) return { ok: false, error: "Invalid exit code in action result." };
  return { ok: true, value: { action: name, ok: true, exitCode: 0 } };
}

// Runs one adb task. Never rejects. Returns { ok, stdout } or { ok: false, error }.
async function runTask(task, exec) {
  let outcome;
  try {
    outcome = await exec(task.argv);
  } catch {
    return { ok: false, error: "The device runner failed for step: " + task.step };
  }
  if (!outcome || typeof outcome !== "object" || !Number.isInteger(outcome.exitCode)) {
    return { ok: false, error: "The device runner returned no exit code." };
  }
  if (outcome.exitCode !== 0) {
    return { ok: false, error: "ADB step failed with exit code " + outcome.exitCode + ": " + task.step };
  }
  return { ok: true, stdout: toBytes(outcome.stdout) };
}

function succeed(name, captured) {
  let result;
  if (name === "screenshot") {
    if (!captured || !captured.length) return { ok: false, error: "The device returned no screenshot data." };
    if (captured.length > MAX_PNG_BYTES) return { ok: false, error: "Screenshot is too large." };
    if (!isPng(captured)) return { ok: false, error: "The device returned data that is not a PNG." };
    result = { action: name, ok: true, pngBase64: Buffer.from(captured).toString("base64") };
  } else {
    result = { action: name, ok: true, exitCode: 0 };
  }
  const checked = validateDeviceActionResult(name, result);
  return checked.ok ? { ok: true, action: name, result: checked.value } : { ok: false, error: checked.error };
}

// Runs one validated action through an injected exec function.
// exec(argv) must resolve to { exitCode: number, stdout?: Uint8Array }.
// A cleanup task always runs, even when a step before it fails.
export async function runDeviceAction(name, args, exec, options = {}) {
  if (typeof exec !== "function") return { ok: false, error: "A device runner is required." };
  const built = buildAdbCommands(name, args, options);
  if (!built.ok) return { ok: false, error: built.error };
  const cleanup = built.tasks.filter((task) => task.cleanup);
  let captured = null;
  try {
    for (const task of built.tasks) {
      if (task.cleanup) continue;
      const step = await runTask(task, exec);
      if (!step.ok) return { ok: false, error: step.error };
      if (task.capture === "binary") captured = step.stdout;
    }
    return succeed(built.action, captured);
  } finally {
    for (const task of cleanup) await runTask(task, exec);
  }
}

// Gemini function declarations for the allowed actions.
export function deviceActionDeclarations() {
  return DEVICE_ACTION_NAMES.map((name) => ({
    name: "device_" + name,
    description: DEVICE_ACTIONS[name].description,
    parameters: {
      type: "OBJECT",
      properties: Object.fromEntries(Object.entries(DEVICE_ACTIONS[name].params)
        .map(([key, spec]) => [key, { type: spec.kind === "package" ? "STRING" : "INTEGER" }])),
      required: Object.keys(DEVICE_ACTIONS[name].params),
    },
  }));
}
