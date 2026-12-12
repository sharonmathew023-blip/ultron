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

const json = (res, status, body, origin) => {
  const payload = JSON.stringify(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (origin) headers["access-control-allow-origin"] = origin;
  res.writeHead(status, headers);
  res.end(payload);
};

function tokenMatches(given, expected) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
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
      ? { ok: false, error: "Request body is too large." }
      : { ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, error: "Request body could not be read." }));
  });
}

// Creates the HTTP server. Call server.listen(port, "127.0.0.1") to start it.
export function createDeviceAgent({ exec, token, origins = DEFAULT_ORIGINS, serial = "" } = {}) {
  if (typeof exec !== "function") throw new Error("A device exec function is required.");
  if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH) {
    throw new Error("A local agent token of at least " + MIN_TOKEN_LENGTH + " characters is required.");
  }
  if (serial && !isValidSerial(serial)) throw new Error("ULTRON_DEVICE_SERIAL is not a valid device serial.");
  if (!Array.isArray(origins) || !origins.length || !origins.every((o) => typeof o === "string" && /^https?:\/\/[A-Za-z0-9.:\-]+$/.test(o))) {
    throw new Error("A list of allowed http(s) origins is required.");
  }
  const allowedOrigins = new Set(origins.map((o) => o.replace(/\/$/, "")));

  // One action at a time: a screenshot uses one fixed path on the phone, so two
  // overlapping screenshots could read or delete each other's file.
  let busy = false;

  const server = createServer(async (req, res) => {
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
        "access-control-allow-headers": "content-type, " + TOKEN_HEADER,
        "access-control-max-age": "600",
        "cache-control": "no-store",
      };
      if (origin) headers["access-control-allow-origin"] = origin;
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
      json(res, 200, { ok: true, protocol: DEVICE_BRIDGE_PROTOCOL_VERSION, actions: DEVICE_ACTION_NAMES, serial: serial || null }, origin);
      return;
    }

    if (req.method === "POST" && path === "/action") {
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

    json(res, 404, { ok: false, error: "Unknown route." }, origin);
  });

  async function handleAction(req, res, origin) {
    const type = String(req.headers["content-type"] || "");
    if (!type.toLowerCase().startsWith("application/json")) {
      json(res, 415, { ok: false, error: "Send a JSON body." }, origin);
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      json(res, 413, { ok: false, error: body.error }, origin);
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
    const result = await runDeviceAction(name, args, exec, { serial });
    json(res, result.ok ? 200 : 502, result, origin);
  }

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  return server;
}
