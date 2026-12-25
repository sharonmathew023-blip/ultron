// ULTRON local device agent: a small HTTP server that runs allowlisted adb actions.
// It listens on 127.0.0.1 only. Every request needs a local token, and browser origins
// outside the allowlist are refused. The adb runner is injected, so tests use a fake exec.
//
// Start it with device-agent/server.js. Never put the token in the repository.

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import {
  DEVICE_ACTION_NAMES,
  DEVICE_BRIDGE_PROTOCOL_VERSION,
  isValidSerial,
  runDeviceAction,
  validateDeviceAction,
} from "../device-bridge.js";

export const DEFAULT_ORIGINS = Object.freeze(["https://sharonmathew023-blip.github.io"]);
export const MIN_TOKEN_LENGTH = 32;
const MAX_BODY_BYTES = 8 * 1024;
const TOKEN_HEADER = "x-ultron-agent-token";
const REQUEST_ID_HEADER = "x-ultron-request-id";
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_BODY_TIMEOUT_MS = 10_000;
const LOCAL_APPROVAL_TIMEOUT_MS = 45_000;
const MAX_DEDUPE_ENTRIES = 200;

// A request must name exactly one Host. Two Host headers can smuggle a second name
// past a check that reads only one value, so they are refused before anything else.
function hostHeaderCount(rawHeaders) {
  if (!Array.isArray(rawHeaders)) return 0;
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    if (typeof name === "string" && name.toLowerCase() === "host") count += 1;
  }
  return count;
}

// Only this machine may address the agent by name, and only on the port it really
// listens on. A DNS-rebinding host or another port is refused before any other check.
function hostAllowed(hostHeader, boundPort) {
  if (typeof hostHeader !== "string" || !hostHeader) return false;
  const text = hostHeader.trim().toLowerCase();
  if (!text || text.includes(" ") || text.includes("/") || text.includes("@")) return false;
  let name = "";
  let port = "";
  const ipv6 = /^\[([0-9a-f:]+)\](?::([0-9]{1,5}))?$/.exec(text);
  if (ipv6) {
    name = ipv6[1];
    port = ipv6[2] || "";
  } else {
    const parts = text.split(":");
    if (parts.length > 2) return false;
    name = parts[0];
    port = parts[1] || "";
  }
  if (name !== "127.0.0.1" && name !== "localhost") return false;
  if (!port) return Number(boundPort) === 80;
  if (!/^[0-9]{1,5}$/.test(port)) return false;
  return Number(port) === Number(boundPort);
}

const json = (res, status, body, origin, extraHeaders = null) => {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (origin) headers["access-control-allow-origin"] = origin;
  if (extraHeaders && typeof extraHeaders === "object") {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (typeof v === "string" && v.trim()) headers[k] = v.trim();
    }
  }
  res.writeHead(status, headers);
  res.end(payload);
};

function sendVerifyError(res, origin, error) {
  if (error && error.status === 429) {
    const extra = error.retryAfter ? { "retry-after": String(error.retryAfter) } : null;
    json(res, 429, { ok: false, error: "Worker signature verification is rate-limited. Wait a moment and try again." }, origin, extra);
    return;
  }
  json(res, 503, { ok: false, error: "Worker signature verification is unavailable." }, origin);
}

function tokenMatches(given, expected) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Reads the body with a hard time limit, so a stalled client cannot hold the busy lock.
function readBody(req, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, timedOut: true, error: "The request body took too long to arrive." });
    }, timeoutMs);
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => finish(tooLarge
      ? { ok: false, tooLarge: true, error: "Request body is too large." }
      : { ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("aborted", () => finish({ ok: false, aborted: true, error: "The request was closed before the body arrived." }));
    req.on("close", () => finish({ ok: false, aborted: true, error: "The request was closed before the body arrived." }));
    req.on("error", () => finish({ ok: false, error: "Request body could not be read." }));
  });
}

// Creates the HTTP server. Call server.listen(port, "127.0.0.1") to start it.
export function createDeviceAgent({ exec, token, origins = DEFAULT_ORIGINS, serial = "", bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS, verifyAction = async () => false, approveAction = async () => false, probeDevice = null, approvalTimeoutMs = LOCAL_APPROVAL_TIMEOUT_MS } = {}) {
  if (typeof exec !== "function") throw new Error("A device exec function is required.");
  if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("A local agent token of at least " + MIN_TOKEN_LENGTH + " printable characters without spaces is required.");
  }
  if (serial && !isValidSerial(serial)) throw new Error("ULTRON_DEVICE_SERIAL is not a valid device serial.");
  if (typeof verifyAction !== "function") throw new Error("A Worker action verifier is required.");
  if (typeof approveAction !== "function") throw new Error("An action approval function is required.");
  if (probeDevice !== null && typeof probeDevice !== "function") throw new Error("Invalid ADB device probe.");
  if (!Number.isInteger(approvalTimeoutMs) || approvalTimeoutMs < 1 || approvalTimeoutMs > 120_000) throw new Error("Invalid local approval timeout.");
  if (!Array.isArray(origins) || !origins.length || !origins.every((o) => typeof o === "string" && /^https?:\/\/[A-Za-z0-9.:\-]+$/.test(o))) {
    throw new Error("A list of allowed http(s) origins is required.");
  }
  const allowedOrigins = new Set(origins.map((o) => o.replace(/\/$/, "")));

  // One action at a time: a screenshot uses one fixed path on the phone, so two
  // overlapping screenshots could read or delete each other's file.
  let busy = false;
  if (!Number.isInteger(bodyTimeoutMs) || bodyTimeoutMs < 50 || bodyTimeoutMs > 120_000) {
    throw new Error("bodyTimeoutMs must be an integer between 50 and 120000.");
  }

  // Short-lived duplicate suppression for identical request ids. Memory only: it does
  // not survive a restart and it cannot promise exactly-once execution.
  const seenRequests = new Map();
  const claimRequest = (proof) => {
    const now = Date.now();
    for (const [key, expiry] of seenRequests) if (expiry <= now) seenRequests.delete(key);
    if (seenRequests.has(proof.id)) return "duplicate";
    // Never evict a still-valid signed proof to make room for a new action.
    if (seenRequests.size >= MAX_DEDUPE_ENTRIES) return "full";
    seenRequests.set(proof.id, proof.expiresAt);
    return "ok";
  };
  // Keep the phone shown at Connect pinned through subsequent actions and rechecks.
  let targetSerial = serial;
  const deviceStatus = async () => {
    if (!probeDevice) return null;
    try {
      const device = await probeDevice(targetSerial);
      if (!device?.ready) return { ready: false, status: device?.status || "not_ready" };
      if (!isValidSerial(device.serial) || (targetSerial && targetSerial !== device.serial)) {
        return { ready: false, status: "no_device" };
      }
      targetSerial = device.serial;
      return device;
    } catch { return { ready: false, status: "adb_unavailable" }; }
  };

  const server = createServer(async (req, res) => {
    if (hostHeaderCount(req.rawHeaders) > 1) {
      json(res, 400, { ok: false, error: "Bad request." });
      return;
    }
    const bound = server.address();
    const boundPort = bound && typeof bound === "object" ? bound.port : 0;
    if (!hostAllowed(req.headers.host, boundPort)) {
      json(res, 403, { ok: false, error: "This host is not allowed." });
      return;
    }

    const originHeader = req.headers.origin;
    let origin = "";
    if (typeof originHeader === "string" && originHeader) {
      const clean = originHeader.replace(/\/$/, "");
      if (!allowedOrigins.has(clean)) {
        json(res, 403, { ok: false, error: "This origin is not allowed." });
        return;
      }
      origin = clean;
    }

    if (req.method === "OPTIONS") {
      const headers = {
        "access-control-allow-methods": "GET, POST, OPTIONS",
        // Every header device-client.js sends must be listed here, or the browser
        // blocks the real request after the preflight.
        "access-control-allow-headers": "content-type, " + TOKEN_HEADER + ", " + REQUEST_ID_HEADER + ", cache-control",
        "access-control-max-age": "600",
        "cache-control": "no-store",
      };
      if (origin) headers["access-control-allow-origin"] = origin;
      // Chrome asks before an HTTPS page may reach a private address. Allow it only for
      // an origin that already passed the allowlist above.
      if (origin && req.headers["access-control-request-private-network"] === "true") {
        headers["access-control-allow-private-network"] = "true";
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    if (!tokenMatches(req.headers[TOKEN_HEADER], token)) {
      json(res, 401, { ok: false, error: "A valid local agent token is required." }, origin);
      return;
    }

    const path = String(req.url || "").split("?")[0];

    if (req.method === "GET" && path === "/health") {
      const device = await deviceStatus();
      json(res, 200, { ok: true, protocol: DEVICE_BRIDGE_PROTOCOL_VERSION, actions: DEVICE_ACTION_NAMES, serial: (device && device.serial) || serial || null, ...(device ? { adbReady: device.ready === true, adbStatus: device.status } : {}) }, origin);
      return;
    }

    if (req.method === "POST" && path === "/action") {
      // The request ID must match the signed proof. It is claimed only after
      // independent Worker verification, so unsigned requests cannot burn IDs.
      const requestIdHeader = req.headers[REQUEST_ID_HEADER];
      if (requestIdHeader !== undefined) {
        const requestId = typeof requestIdHeader === "string" ? requestIdHeader : "";
        if (!REQUEST_ID_RE.test(requestId)) {
          json(res, 400, { ok: false, error: "The request id must be 8 to 64 letters, digits, _ or -." }, origin);
          return;
        }
      }
      // Take the lock before reading the body, so a slow client cannot start a second
      // action while the first one is still waiting for its request body.
      if (busy) {
        json(res, 429, { ok: false, error: "Another device action is still running." }, origin);
        return;
      }
      busy = true;
      try {
        await handleAction(req, res, origin);
      } finally {
        busy = false;
      }
      return;
    }

    if (req.method === "POST" && path === "/verify") {
      await handleVerification(req, res, origin);
      return;
    }

    json(res, 404, { ok: false, error: "Unknown route." }, origin);
  });

  async function handleAction(req, res, origin) {
    const type = String(req.headers["content-type"] || "");
    if (!type.toLowerCase().startsWith("application/json")) {
      json(res, 415, { ok: false, error: "Send a JSON body." }, origin);
      return;
    }
    const body = await readBody(req, bodyTimeoutMs);
    if (res.destroyed || res.writableEnded) return;
    if (!body.ok) {
      const status = body.timedOut ? 408 : body.tooLarge ? 413 : body.aborted ? 400 : 400;
      json(res, status, { ok: false, error: body.error }, origin);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      json(res, 400, { ok: false, error: "The JSON body is not valid." }, origin);
      return;
    }
    const name = parsed && typeof parsed === "object" ? parsed.name : undefined;
    const args = parsed && typeof parsed === "object" ? parsed.args : undefined;
    const checked = validateDeviceAction(name, args);
    if (!checked.ok) {
      json(res, 400, { ok: false, error: checked.error }, origin);
      return;
    }
    const proof = parsed && parsed.proof;
    const requestId = req.headers[REQUEST_ID_HEADER];
    if (!proofMatchesAction(proof, name, checked.args, requestId)) {
      json(res, 403, { ok: false, error: "A complete Worker-signed action proof is required." }, origin);
      return;
    }
    let verified = false;
    try { verified = await verifyAction(structuredClone(proof)); } catch (error) {
      sendVerifyError(res, origin, error);
      return;
    }
    if (verified !== true) {
      json(res, 403, { ok: false, error: "The Worker did not sign this device action." }, origin);
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (proof.expiresAt <= Date.now()) {
      json(res, 403, { ok: false, error: "The phone action expired." }, origin);
      return;
    }
    const claim = claimRequest(proof);
    if (claim !== "ok") {
      json(res, claim === "duplicate" ? 409 : 429, { ok: false, error: claim === "duplicate" ? "This request id was already used. Do not repeat the action." : "Too many signed device actions. Wait for earlier proofs to expire." }, origin);
      return;
    }
    const device = await deviceStatus();
    if (res.destroyed || res.writableEnded) return;
    if (device && device.ready !== true) {
      json(res, 503, { ok: false, error: "ADB device is not ready: " + device.status + ". Reconnect and approve USB debugging, or select one device." }, origin);
      return;
    }
    const selectedSerial = (device && device.serial) || serial;
    // If the browser stops or times out before local approval, cancel the prompt
    // and prevent a late yes from operating the phone. Pin the approved serial.
    const approval = new AbortController();
    const abortApproval = () => approval.abort();
    res.once("close", abortApproval);
    const timer = setTimeout(abortApproval, Math.max(1, Math.min(approvalTimeoutMs, proof.expiresAt - Date.now())));
    let approved = false;
    try {
      const cancelled = new Promise(resolve => approval.signal.addEventListener("abort", () => resolve(false), { once: true }));
      approved = await Promise.race([cancelled, Promise.resolve().then(() => approveAction({ name, args: structuredClone(checked.args), serial: selectedSerial || null, signal: approval.signal }))]);
    } catch {} finally {
      clearTimeout(timer);
      res.removeListener("close", abortApproval);
    }
    if (res.destroyed || res.writableEnded) return;
    if (approved !== true || approval.signal.aborted) {
      json(res, 403, { ok: false, error: "The device action was not approved locally or approval expired." }, origin);
      return;
    }
    // Recheck signature and expiry immediately before ADB, and never begin a
    // new action if the response connection has already been cancelled.
    if (!proofMatchesAction(proof, name, checked.args, requestId)) {
      json(res, 403, { ok: false, error: "The Worker-signed action expired." }, origin);
      return;
    }
    try { verified = await verifyAction(structuredClone(proof), { fresh: true }); } catch (error) {
      sendVerifyError(res, origin, error);
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (verified !== true || !proofMatchesAction(proof, name, checked.args, requestId)) {
      json(res, 403, { ok: false, error: "The Worker did not sign this device action or it expired." }, origin);
      return;
    }
    const result = await runDeviceAction(name, checked.args, exec, { serial: selectedSerial });
    json(res, result.ok ? 200 : 502, result, origin);
  }

  async function handleVerification(req, res, origin) {
    const type = String(req.headers["content-type"] || "");
    if (!type.toLowerCase().startsWith("application/json")) {
      json(res, 415, { ok: false, error: "Send a JSON body." }, origin);
      return;
    }
    const body = await readBody(req, bodyTimeoutMs);
    if (res.destroyed || res.writableEnded) return;
    if (!body.ok) {
      const status = body.timedOut ? 408 : body.tooLarge ? 413 : 400;
      json(res, status, { ok: false, error: body.error }, origin);
      return;
    }
    let parsed;
    try { parsed = JSON.parse(body.text); } catch {
      json(res, 400, { ok: false, error: "The JSON body is not valid." }, origin);
      return;
    }
    const proof = parsed && parsed.proof;
    if (!proofMatchesAction(proof, null, null, req.headers[REQUEST_ID_HEADER])) {
      json(res, 403, { ok: true, verified: false }, origin);
      return;
    }
    try {
      const verified = await verifyAction(structuredClone(proof));
      if (verified !== true) {
        json(res, 403, { ok: true, verified: false }, origin);
        return;
      }
      json(res, 200, { ok: true, verified: true }, origin);
    } catch (error) {
      sendVerifyError(res, origin, error);
    }
  }

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  return server;
}

function proofMatchesAction(proof, actionName, args, requestId) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  const allowed = new Set(["id", "name", "args", "round", "expiresAt", "sub", "signature"]);
  if (Object.keys(proof).some(key => !allowed.has(key))) return false;
  if (typeof proof.id !== "string" || !/^dev-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(proof.id)) return false;
  if (requestId !== proof.id) return false;
  if (typeof proof.name !== "string" || !proof.name.startsWith("device_")) return false;
  const proofAction = proof.name.slice(7);
  if (!DEVICE_ACTION_NAMES.includes(proofAction) || actionName && proofAction !== actionName) return false;
  const checked = validateDeviceAction(proofAction, proof.args);
  if (!checked.ok || !proof.args || (actionName && JSON.stringify(checked.args) !== JSON.stringify(args))) return false;
  if (!Number.isInteger(proof.round) || proof.round < 1 || proof.round > 3) return false;
  if (!Number.isInteger(proof.expiresAt) || proof.expiresAt <= Date.now() || proof.expiresAt > Date.now() + 10 * 60 * 1000 + 30_000) return false;
  if (typeof proof.sub !== "string" || !proof.sub || proof.sub.length > 255) return false;
  if (typeof proof.signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(proof.signature)) return false;
  return true;
}
