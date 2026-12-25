// Run on the computer connected by USB, with the same ULTRON_AGENT_TOKEN as the agent.
//   node device-agent/smoke.mjs --check              (GET /health only)
//   node device-agent/smoke.mjs [packageName] [x] [y]  (isolated test setup only)
// The second form requires a test signing secret and operates the phone.

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_BRIDGE_PROTOCOL_VERSION, DEVICE_ACTION_NAMES } from "../device-bridge.js";
import { signDeviceAction } from "../worker.js";

const rawBase = (process.env.ULTRON_AGENT_URL || "http://127.0.0.1:8765").replace(/\/$/, "");
let parsedBase;
try {
  parsedBase = new URL(rawBase);
} catch {
  console.error("ULTRON_AGENT_URL is not a valid URL.");
  process.exit(2);
}
if (parsedBase.protocol !== "http:" || parsedBase.username || parsedBase.password ||
    parsedBase.pathname !== "/" || parsedBase.search || parsedBase.hash ||
    (parsedBase.hostname !== "127.0.0.1" && parsedBase.hostname !== "localhost")) {
  console.error("ULTRON_AGENT_URL must target http://127.0.0.1 or http://localhost only.");
  process.exit(2);
}
const base = parsedBase.origin;
function request(path, options) {
  return fetch(base + path, {
    ...options, redirect: "error", signal: AbortSignal.timeout(path === "/action" ? 150_000 : 30_000),
  });
}

const token = process.env.ULTRON_AGENT_TOKEN || "";
if (token.length < 32) {
  console.error("ULTRON_AGENT_TOKEN must be set to at least 32 characters (same value as the server).");
  process.exit(2);
}
const signingSecret = process.env.ULTRON_DEVICE_SIGNING_SECRET || "";
const sub = process.env.ULTRON_DEVICE_SUB || "smoke-owner";

const packageName = process.argv[2] || "com.google.android.youtube";
const x = Number(process.argv[3] || 540);
const y = Number(process.argv[4] || 1200);

let failures = 0;
function report(label, ok, detail = "") {
  if (!ok) failures += 1;
  console.log((ok ? "PASS  " : "FAIL  ") + label + (detail ? "  " + detail : ""));
}

async function buildSignedProof(name, args, round = 1) {
  const id = "dev-" + randomUUID();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  const fullName = "device_" + name;
  const signature = await signDeviceAction(signingSecret, { id, name: fullName, args, round, expiresAt, sub });
  return { id, name: fullName, args, round, expiresAt, sub, signature };
}

async function call(name, args) {
  const proof = await buildSignedProof(name, args);
  const headers = {
    "content-type": "application/json",
    "x-ultron-agent-token": token,
    "x-ultron-request-id": proof.id,
  };
  try {
    const verifyRes = await request("/verify", {
      method: "POST",
      headers,
      body: JSON.stringify({ proof }),
    });
    const verifyBody = await verifyRes.json().catch(() => null);
    if (verifyRes.status !== 200 || !verifyBody || verifyBody.verified !== true) {
      return { status: verifyRes.status, body: verifyBody || { error: "proof verification failed" } };
    }
    const response = await request("/action", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, args, proof }),
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: null, error: error.message };
  }
}

// 1. health
try {
  const response = await request("/health", { headers: { "x-ultron-agent-token": token } });
  const body = await response.json();
  const compatible = response.ok && body?.ok === true && body.protocol === DEVICE_BRIDGE_PROTOCOL_VERSION &&
    Array.isArray(body.actions) && DEVICE_ACTION_NAMES.every(name => body.actions.includes(name));
  const ready = compatible && body.adbReady === true && typeof body.serial === "string" && body.serial.length > 0;
  const reasons = ["adb_unavailable", "multiple_devices", "no_device", "unauthorized", "offline", "not_ready"];
  report("health", ready, ready ? "ADB device ready" :
    (compatible && reasons.includes(body.adbStatus) ? body.adbStatus : "Check the local agent version and configuration."));
  if (response.status === 401) {
    console.error("The token does not match the server token.");
    process.exit(1);
  }
  if (!ready) process.exit(1);
  if (process.argv[2] === "--check") process.exit(0);
} catch (error) {
  console.error("Cannot reach " + base + ": " + error.message);
  console.error("Is device-agent/server.js running in another window?");
  process.exit(1);
}

// 2. unsigned /action must be rejected (403)
try {
  const unsigned = await request("/action", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ultron-agent-token": token },
    body: JSON.stringify({ name: "screenshot", args: {} }),
  });
  report("unsigned_rejected", unsigned.status === 403, "status " + unsigned.status);
} catch (error) {
  report("unsigned_rejected", false, error.message);
}

if (failures) process.exit(1);
if (signingSecret.length < 32) {
  console.error("For readiness only, use --check. Full actions require an isolated test signing secret.");
  process.exit(2);
}

// 3. screenshot
const shot = await call("screenshot", {});
const png = shot.body && shot.body.result ? shot.body.result.pngBase64 : "";
const pngOk = shot.status === 200 && typeof png === "string" && png.length > 100;
if (pngOk) {
  const file = join(tmpdir(), "ultron-smoke-" + randomUUID() + ".png");
  await writeFile(file, Buffer.from(png, "base64"), { flag: "wx", mode: 0o600 });
  report("screenshot", true, Math.round(png.length * 3 / 4 / 1024) + " KB, saved to " + file);
} else {
  report("screenshot", false, (shot.body && shot.body.error) || "status " + shot.status);
}
if (failures) process.exit(1);

// 4. open_app
const open = await call("open_app", { packageName });
report("open_app", open.status === 200 && open.body && open.body.ok === true, packageName + (open.status === 200 ? "" : " " + ((open.body && open.body.error) || open.status)));
if (failures) process.exit(1);

// 5. tap and 6. swipe
const tap = await call("tap", { x, y });
report("tap", tap.status === 200 && tap.body && tap.body.ok === true, x + "," + y + (tap.status === 200 ? "" : " " + ((tap.body && tap.body.error) || tap.status)));
if (failures) process.exit(1);

const swipe = await call("swipe", { x1: x, y1: y + 400, x2: x, y2: Math.max(0, y - 400), durationMs: 300 });
report("swipe", swipe.status === 200 && swipe.body && swipe.body.ok === true, swipe.status === 200 ? "" : ((swipe.body && swipe.body.error) || String(swipe.status)));

console.log(failures ? failures + " check(s) failed." : "All checks passed.");
process.exit(failures ? 1 : 0);
