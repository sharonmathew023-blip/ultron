// ULTRON local device agent: the real adb runner. The only file that starts a process.
// It always passes an argument array to adb, never a shell string.

import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 9_000_000;
const MAX_STDERR_CHARS = 500;
const TIMEOUT_EXIT_CODE = 124;

// Returns exec(argv) -> Promise<{ exitCode, stdout, stderr }>.
export function createAdbExec({ adbPath = process.env.ADB_PATH || "adb", timeoutMs = 20_000 } = {}) {
  return function exec(argv) {
    return new Promise((resolve) => {
      if (!Array.isArray(argv) || !argv.length || !argv.every((part) => typeof part === "string" && !part.includes("\0"))) {
        resolve({ exitCode: -3, stdout: Buffer.alloc(0), stderr: "Invalid adb arguments." });
        return;
      }

      let child;
      try {
        child = spawn(adbPath, argv, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch {
        resolve({ exitCode: -4, stdout: Buffer.alloc(0), stderr: "adb could not start." });
        return;
      }

      const out = [];
      let size = 0;
      let stderr = "";
      let done = false;

      const finish = (exitCode) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout: Buffer.concat(out), stderr });
      };

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(TIMEOUT_EXIT_CODE);
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
          child.kill("SIGKILL");
          finish(-5);
          return;
        }
        out.push(chunk);
      });
      child.stderr.on("data", (chunk) => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_STDERR_CHARS - stderr.length);
      });
      child.on("error", () => finish(-4));
      child.on("close", (code) => finish(Number.isInteger(code) ? code : -1));
    });
  };
}

// Read only the adb transport inventory. When no serial is configured, refuse
// ambiguous device lists rather than allowing adb to select a different phone.
export async function probeAdbDevice(exec, preferredSerial = "") {
  let result;
  try { result = await exec(["devices"]); } catch { return { ready: false, status: "adb_unavailable" }; }
  if (!result || result.exitCode !== 0) return { ready: false, status: "adb_unavailable" };
  const raw = Buffer.from(result.stdout || []).toString("utf8");
  const entries = raw.split(/\r?\n/).map(line => /^([A-Za-z0-9._:-]{1,64})\s+(device|offline|unauthorized|recovery|sideload|bootloader|no permissions)(?:\s.*)?$/.exec(line.trim())).filter(Boolean);
  const selected = preferredSerial ? entries.find(entry => entry[1] === preferredSerial) : entries.length === 1 ? entries[0] : null;
  if (!selected) return { ready: false, status: !preferredSerial && entries.length > 1 ? "multiple_devices" : "no_device" };
  if (selected[2] !== "device") return { ready: false, status: selected[2] === "unauthorized" ? "unauthorized" : selected[2] === "offline" ? "offline" : "not_ready" };
  return { ready: true, status: "ready", serial: selected[1] };
}
