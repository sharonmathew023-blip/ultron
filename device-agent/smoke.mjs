// ULTRON device agent smoke check. Run it on the computer that has the phone on USB,
// while device-agent/server.js is running in another window:
//   $env:ULTRON_AGENT_TOKEN = "..."
//   $env:ULTRON_DEVICE_SIGNING_SECRET = "..."   # must match the Worker secret for signed proofs
//   node device-agent/smoke.mjs [packageName] [x] [y]
//
// It calls the real agent over 127.0.0.1/localhost only, verifies proofs, and checks all four actions.
// The tap lands on the point you give, by default near the middle of the screen.
// The swipe goes from that point upward, which scrolls the current screen.

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signDeviceAction } from "../worker.js";

const rawBase = (process.env.ULTRON_AGENT_URL || "http://127.0.0.1:8765").replace(/\/$/, "");
let parsedBase;
try {
  parsedBase = new URL(rawBase);
} catch {
  console.error("ULTRON_AGENT_URL is not a valid URL.");
  process.exit(2);
}
if (parsedBase.protocol !== "http:" || (parsedBase.hostname !== "127.0.0.1" && parsedBase.hostname !== "localhost")) {
  console.error("ULTRON_AGENT_URL must target http://127.0.0.1 or http://localhost only.");
  process.exit(2);
}
const base = parsedBase.origin;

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
    const verifyRes = await fetch(base + "/verify", {
      method: "POST",
      headers,
      body: JSON.stringify({ proof }),
    });
    const verifyBody = await verifyRes.json().catch(() => null);
    if (verifyRes.status !== 200 || !verifyBody || verifyBody.verified !== true) {
      return { status: verifyRes.status, body: verifyBody || { error: "proof verification failed" } };
    }
    const response = await fetch(base + "/action", {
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
  const response = await fetch(base + "/health", { headers: { "x-ultron-agent-token": token } });
  const body = await response.json();
  report("health", response.status === 200 && body.ok === true, "protocol " + body.protocol + ", serial " + (body.serial || "first device"));
  if (response.status === 401) {
    console.error("The token does not match the server token.");
    process.exit(1);
  }
  if (response.status !== 200) process.exit(1);
} catch (error) {
  console.error("Cannot reach " + base + ": " + error.message);
  console.error("Is device-agent/server.js running in another window?");
  process.exit(1);
}

// 2. unsigned /action must be rejected (403)
try {
  const unsigned = await fetch(base + "/action", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ultron-agent-token": token },
    body: JSON.stringify({ name: "screenshot", args: {} }),
  });
  report("unsigned_rejected", unsigned.status === 403, "status " + unsigned.status);
} catch (error) {
  report("unsigned_rejected", false, error.message);
}

if (signingSecret.length < 32) {
  console.error("ULTRON_DEVICE_SIGNING_SECRET (32+ chars) is required to sign smoke-test proofs for /verify and /action.");
  process.exit(2);
}

// 3. screenshot
const shot = await call("screenshot", {});
const png = shot.body && shot.body.result ? shot.body.result.pngBase64 : "";
const pngOk = shot.status === 200 && typeof png === "string" && png.length > 100;
if (pngOk) {
  const file = join(tmpdir(), "ultron-smoke-screen.png");
  await writeFile(file, Buffer.from(png, "base64"));
  report("screenshot", true, Math.round(png.length * 3 / 4 / 1024) + " KB, saved to " + file);
} else {
  report("screenshot", false, (shot.body && shot.body.error) || "status " + shot.status);
}

// 4. open_app
const open = await call("open_app", { packageName });
report("open_app", open.status === 200 && open.body && open.body.ok === true, packageName + (open.status === 200 ? "" : " " + ((open.body && open.body.error) || open.status)));

// 5. tap and 6. swipe
const tap = await call("tap", { x, y });
report("tap", tap.status === 200 && tap.body && tap.body.ok === true, x + "," + y + (tap.status === 200 ? "" : " " + ((tap.body && tap.body.error) || tap.status)));

const swipe = await call("swipe", { x1: x, y1: y + 400, x2: x, y2: Math.max(0, y - 400), durationMs: 300 });
report("swipe", swipe.status === 200 && swipe.body && swipe.body.ok === true, swipe.status === 200 ? "" : ((swipe.body && swipe.body.error) || String(swipe.status)));

console.log(failures ? failures + " check(s) failed." : "All checks passed.");
process.exit(failures ? 1 : 0);
