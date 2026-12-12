// ULTRON device agent smoke check. Run it on the computer that has the phone on USB,
// while device-agent/server.js is running in another window:
//   node device-agent/smoke.mjs [packageName] [x] [y]
//
// It calls the real agent over localhost and checks all four actions in order.
// The tap lands on the point you give, by default near the middle of the screen.
// The swipe goes from that point upward, which scrolls the current screen.

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = (process.env.ULTRON_AGENT_URL || "http://127.0.0.1:8765").replace(/\/$/, "");
const token = process.env.ULTRON_AGENT_TOKEN || "";
if (!token) {
  console.error("ULTRON_AGENT_TOKEN is not set. Use the same value as the server.");
  process.exit(2);
}

const packageName = process.argv[2] || "com.google.android.youtube";
const x = Number(process.argv[3] || 540);
const y = Number(process.argv[4] || 1200);

let failures = 0;
function report(label, ok, detail = "") {
  if (!ok) failures += 1;
  console.log((ok ? "PASS  " : "FAIL  ") + label + (detail ? "  " + detail : ""));
}

async function call(name, args) {
  try {
    const response = await fetch(base + "/action", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ultron-agent-token": token },
      body: JSON.stringify({ name, args }),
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

// 2. screenshot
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

// 3. open_app
const open = await call("open_app", { packageName });
report("open_app", open.status === 200 && open.body && open.body.ok === true, packageName + (open.status === 200 ? "" : " " + ((open.body && open.body.error) || open.status)));

// 4. tap and 5. swipe
const tap = await call("tap", { x, y });
report("tap", tap.status === 200 && tap.body && tap.body.ok === true, x + "," + y + (tap.status === 200 ? "" : " " + ((tap.body && tap.body.error) || tap.status)));

const swipe = await call("swipe", { x1: x, y1: y + 400, x2: x, y2: Math.max(0, y - 400), durationMs: 300 });
report("swipe", swipe.status === 200 && swipe.body && swipe.body.ok === true, swipe.status === 200 ? "" : ((swipe.body && swipe.body.error) || String(swipe.status)));

console.log(failures ? failures + " check(s) failed." : "All checks passed.");
process.exit(failures ? 1 : 0);
