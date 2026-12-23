// ULTRON local device agent: entry point.
// Run on the computer that has the phone on USB:
//   ULTRON_AGENT_TOKEN=<32+ random characters> node device-agent/server.js
// Optional: ULTRON_AGENT_PORT (default 8765), ULTRON_DEVICE_SERIAL, ADB_PATH.
// The server listens on 127.0.0.1 only. It never accepts a command from the network.

import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { createDeviceAgent, DEFAULT_ORIGINS } from "./agent.js";
import { createAdbExec, probeAdbDevice } from "./adb.js";

const token = process.env.ULTRON_AGENT_TOKEN || "";
const workerVerifySecret = process.env.ULTRON_DEVICE_AGENT_VERIFY_SECRET || "";
const workerUrl = "https://openclaude-api.sharonmathew023.workers.dev";
const port = Number(process.env.ULTRON_AGENT_PORT || 8765);
const serial = process.env.ULTRON_DEVICE_SERIAL || "";
const origins = (process.env.ULTRON_AGENT_ORIGINS || DEFAULT_ORIGINS.join(","))
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("ULTRON_AGENT_PORT must be a port number.");
  process.exit(1);
}

const VERIFY_CACHE_TTL_MS = 10_000;
const MAX_VERIFY_CACHE_ENTRIES = 32;

export function createWorkerVerifier(secret, baseUrl, { fetchImpl = fetch, cacheTtlMs = VERIFY_CACHE_TTL_MS } = {}) {
  const verifiedCache = new Map();
  return async (proof) => {
    if (typeof secret !== "string" || secret.length < 32) throw new Error("Worker verification is not configured.");
    let url;
    try { url = new URL(baseUrl); } catch { throw new Error("Worker URL is invalid."); }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
      throw new Error("Worker URL must be an HTTPS origin without credentials, path, query, or fragment.");
    }
    const now = Date.now();
    const cacheKey = proof && typeof proof === "object"
      ? `${proof.id || ""}:${proof.name || ""}:${JSON.stringify(proof.args || {})}:${proof.signature || ""}:${proof.round || ""}:${proof.expiresAt || ""}:${proof.sub || ""}`
      : "";
    if (cacheKey && cacheTtlMs > 0) {
      for (const [key, until] of verifiedCache) {
        if (until <= now) verifiedCache.delete(key);
      }
      const cachedUntil = verifiedCache.get(cacheKey);
      if (cachedUntil && cachedUntil > now && Number.isInteger(proof.expiresAt) && proof.expiresAt > now) {
        return true;
      }
    }
    const response = await fetchImpl(new URL("/device/verify", url.origin), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + secret },
      body: JSON.stringify(proof),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 403) return false;
    if (response.status === 429) {
      const error = new Error("Worker verification is rate-limited.");
      error.status = 429;
      error.retryAfter = response.headers && typeof response.headers.get === "function" ? (response.headers.get("retry-after") || "") : "";
      throw error;
    }
    if (!response.ok) {
      const error = new Error("Worker verification failed with HTTP " + response.status + ".");
      error.status = 503;
      throw error;
    }
    const result = await response.json();
    const ok = Boolean(result && result.verified === true);
    if (ok && cacheKey && cacheTtlMs > 0 && Number.isInteger(proof.expiresAt) && proof.expiresAt > Date.now()) {
      verifiedCache.set(cacheKey, Math.min(Date.now() + cacheTtlMs, proof.expiresAt));
      if (verifiedCache.size > MAX_VERIFY_CACHE_ENTRIES) verifiedCache.delete(verifiedCache.keys().next().value);
    }
    return ok;
  };
}

const isMainModule = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
let server;
if (isMainModule) {
try {
  if (workerVerifySecret.length < 32) throw new Error("Set ULTRON_DEVICE_AGENT_VERIFY_SECRET to the matching Worker secret (at least 32 characters).");
  const exec = createAdbExec({ timeoutMs: 20_000 });
  server = createDeviceAgent({
    exec, token, origins, serial, probeDevice: target => probeAdbDevice(exec, target),
    verifyAction: createWorkerVerifier(workerVerifySecret, workerUrl),
    approveAction: async ({ name, args, serial: target, signal }) => {
      const input = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await input.question(`\nApprove phone action ${name} ${JSON.stringify(args)}${target ? ` on ${target}` : ""}? Type yes to run: `, { signal });
        return answer.trim().toLowerCase() === "yes";
      } finally { input.close(); }
    },
  });
} catch (error) {
  console.error("Device agent did not start: " + error.message);
  process.exit(1);
}

server.listen(port, "127.0.0.1", () => {
  console.log("ULTRON device agent listening on http://127.0.0.1:" + port);
  console.log("Allowed origins: " + origins.join(", "));
  if (serial) console.log("Target device serial: " + serial);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
}
