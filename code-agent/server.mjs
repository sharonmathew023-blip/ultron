import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { openWorkspace } from "./workspace.mjs";
import { CodeError, requireCode } from "./checks.mjs";

const ORIGIN = "https://sharonmathew023-blip.github.io";

async function readBody(req) {
  requireCode(req.headers["content-type"] === "application/json", "Use JSON.");
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireCode(size <= 128000, "Request too large.");
    parts.push(chunk);
  }
  try {
    const obj = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch {}
  throw new CodeError("Invalid request.");
}

function authorized(token, header = "") {
  if (!token) return false;
  const expected = Buffer.from("Bearer " + token), actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// The browser cannot choose a root, command or test. Pairing and every write
// require confirmation from a human in the local terminal.
export function createCodeServer({ root, testFile, confirm, notify = () => {} }) {
  let session, pending, idle, calls = 0, windowEnd = 0;
  function forget() { clearTimeout(idle); session = null; }
  function refresh() {
    clearTimeout(idle);
    idle = setTimeout(forget, 15 * 60_000);
    idle.unref();
  }
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 8000 }, async (req, res) => {
    const reply = (status, value) => {
      if (res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const host = "127.0.0.1:" + server.address()?.port;
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== host ||
        req.headersDistinct.origin?.length !== 1 || req.headers.origin !== ORIGIN) {
      return reply(403, { error: "Origin or host denied." });
    }
    res.setHeader("Access-Control-Allow-Origin", ORIGIN);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") return reply(204);
    if (req.method !== "POST") return reply(405, { error: "Use POST." });
    if (Date.now() >= windowEnd) { windowEnd = Date.now() + 60000; calls = 0; }
    if (++calls > 80) return reply(429, { error: "Too many local requests. Wait a minute." });
    const pairing = req.url === "/pair";
    if (!pairing && (req.headersDistinct.authorization?.length !== 1 ||
        !authorized(session?.token, req.headers.authorization))) {
      return reply(401, { error: "Session ended. Connect again." });
    }
    if (req.url === "/disconnect") {
      pending?.abort();
      forget();
      return reply(200, { disconnected: true });
    }
    if (pending) return reply(409, { error: "The local agent is busy. Try again shortly." });
    const controller = new AbortController();
    pending = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(100000)]);
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    try {
      const body = await readBody(req);
      signal.throwIfAborted();
      if (pairing) {
        requireCode(typeof body.code === "string" && /^[0-9]{6}$/.test(body.code), "Invalid pairing challenge.");
        requireCode(await confirm("pair", body.code, signal), "Pairing declined or expired. Connect again.");
        const project = await openWorkspace(root, { testFile, signal });
        signal.throwIfAborted();
        session = { token: randomBytes(32).toString("base64url"), project };
        refresh();
        notify("Connected. Start a task in ULTRON Code.");
        return reply(200, { token: session.token, state: project.state() });
      }
      refresh();
      const project = session.project;
      switch (req.url) {
        case "/status": return reply(200, { state: project.state() });
        case "/start": return reply(200, await project.start(body.task, signal, body.readOnly));
        case "/step": {
          const result = await project.advance(body.revision, body.response, signal);
          notify("Step " + result.step + "  " + result.label);
          return reply(200, result);
        }
        case "/apply":
        case "/undo":
        case "/discard": {
          const state = await project.decide(body.revision, req.url.slice(1), confirm, signal);
          return reply(200, { state });
        }
        default: return reply(404, { error: "Unknown local action." });
      }
    } catch (err) {
      const reason = signal.aborted ? "Action stopped. Refresh to check the latest state."
        : err instanceof CodeError ? err.message : "Could not access that workspace. Check the project and permissions.";
      reply(400, { error: reason });
    } finally { pending = null; }
  });
  server.on("close", () => { pending?.abort(); forget(); });
  return server;
}
