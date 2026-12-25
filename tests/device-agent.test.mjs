// Run with:  node --test tests/device-agent.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { createDeviceAgent, DEFAULT_ORIGINS, MIN_TOKEN_LENGTH } from "../device-agent/agent.js";
import { createAdbExec, probeAdbDevice } from "../device-agent/adb.js";
import { createWorkerVerifier, approveInTerminal } from "../device-agent/server.js";
import { signDeviceAction } from "../worker.js";

const clientSource = fs.readFileSync(new URL("../device-client.js", import.meta.url), "utf8");

const TOKEN = "test-token-" + "a".repeat(40);
const ACTION_ID = "dev-11111111-2222-3333-4444-555555555555";
const ACTION_PROOF = (name, args, id = ACTION_ID) => ({
  proof: { id, name: "device_" + name, args, round: 1, expiresAt: Date.now() + 60_000, sub: "google-sub-test", signature: "A".repeat(43) },
});
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);

function fakeExec(handler) {
  const calls = [];
  const exec = async (argv) => {
    calls.push(argv);
    return handler ? handler(argv, calls.length - 1) : { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" };
  };
  exec.calls = calls;
  return exec;
}

async function startAgent(options = {}) {
  const exec = options.exec || fakeExec();
  const server = createDeviceAgent({ exec, token: TOKEN, origins: options.origins || DEFAULT_ORIGINS, serial: options.serial || "", verifyAction: options.verifyAction || (async () => true), approveAction: options.approveAction || (async () => true), ...(options.bodyTimeoutMs ? { bodyTimeoutMs: options.bodyTimeoutMs } : {}), ...(options.probeDevice ? { probeDevice: options.probeDevice } : {}), ...(options.approvalTimeoutMs ? { approvalTimeoutMs: options.approvalTimeoutMs } : {}) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    exec,
    port,
    url: "http://127.0.0.1:" + port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

// Raw GET with an explicit Host header, so Host validation can be tested.
function rawGet(port, hostHeader, token) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (hostHeader) headers.host = hostHeader;
    if (token) headers["x-ultron-agent-token"] = token;
    const req = http.request({ host: "127.0.0.1", port, path: "/health", method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

// Runs the real browser client against a fake fetch and returns every header name it sends.
async function clientHeaderNames(agentUrl) {
  const names = new Set();
  const fetchStub = async (url, init = {}) => {
    for (const key of Object.keys((init && init.headers) || {})) names.add(key.toLowerCase());
    const body = String(url).endsWith("/health")
      ? { ok: true, protocol: 1, actions: ["open_app", "screenshot", "tap", "swipe"], serial: null }
      : String(url).endsWith("/verify") ? { ok: true, verified: true }
      : { ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const context = { URL, AbortController, setTimeout, clearTimeout, atob, btoa, Response, crypto: globalThis.crypto, fetch: fetchStub, console };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(clientSource, context);
  const client = context.ULTRONDeviceClient;
  client.setAgentUrl(agentUrl);
  assert.equal(client.setToken(TOKEN), true);
  await client.health();
  // Go through the approval loop so the client mints a valid one-shot permit.
  let round = 0;
  await client.runDeviceLoop({
    approve: async () => true,
    sendRound: async () => {
      round += 1;
      return round === 1
        ? { kind: "device", request: { id: ACTION_ID, name: "device_tap", args: { x: 1, y: 2 }, round: 1, expiresAt: Date.now() + 60_000, sub: "google-sub-test", signature: "A".repeat(43) } }
        : { kind: "text", text: "done" };
    },
  });
  return [...names];
}

// Sends a raw GET with two Host headers, in the given order.
function rawGetTwoHosts(port, hosts, token) {
  return new Promise((resolve, reject) => {
    const lines = hosts.map((host) => "Host: " + host + "\r\n").join("") +
      (token ? "x-ultron-agent-token: " + token + "\r\n" : "") +
      "Connection: close\r\n\r\n";
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write("GET /health HTTP/1.1\r\n" + lines);
    });
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString("utf8"); });
    socket.on("close", () => {
      const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(data) || [])[1] || 0);
      resolve({ status, body: data });
    });
    socket.on("error", reject);
    socket.setTimeout(2000, () => { socket.destroy(); });
  });
}

// Sends a raw HTTP request, optionally without ending the body.
function rawRequest(port, headers, bodyText, { end = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/action", method: "POST", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), req }));
    });
    req.on("error", reject);
    if (bodyText) req.write(bodyText);
    if (end) req.end();
  });
}

const auth = { "content-type": "application/json", "x-ultron-agent-token": TOKEN };

test("ADB inventory diagnoses missing, unauthorized, offline and ambiguous devices", async () => {
  const output = listing => async argv => {
    assert.deepEqual(argv, ['devices']);
    return { exitCode: 0, stdout: Buffer.from('List of devices attached\r\n' + listing) };
  };
  assert.deepEqual(await probeAdbDevice(output('A1\tdevice\r\n')), { ready: true, status: 'ready', serial: 'A1' });
  assert.equal((await probeAdbDevice(output(''))).status, 'no_device');
  assert.equal((await probeAdbDevice(output('A1\tunauthorized\n'))).status, 'unauthorized');
  assert.equal((await probeAdbDevice(output('A1\toffline\n'))).status, 'offline');
  assert.equal((await probeAdbDevice(output('A1\tdevice\nB2\tunauthorized\n'))).status, 'multiple_devices');
  assert.equal((await probeAdbDevice(output('A1\tdevice\nB2\tdevice\n'), 'B2')).serial, 'B2');
  assert.equal((await probeAdbDevice(async () => ({ exitCode: -4 }))).status, 'adb_unavailable');
});

test("agent health distinguishes running server from authorized phone and pins actual device", async () => {
  let device = { ready: false, status: 'unauthorized' };
  let selected;
  const agent = await startAgent({ probeDevice: async () => device, approveAction: async action => { selected = action.serial; return true; } });
  try {
    const health = async () => (await fetch(agent.url + '/health', { headers: auth })).json();
    assert.equal((await health()).adbReady, false);
    device = { ready: true, status: 'ready', serial: 'B2' };
    assert.equal((await health()).serial, 'B2');
    const res = await fetch(agent.url + '/action', { method: 'POST', headers: { ...auth, 'x-ultron-request-id': ACTION_ID }, body: JSON.stringify({ name: 'tap', args: { x: 1, y: 2 }, ...ACTION_PROOF('tap', { x: 1, y: 2 }) }) });
    assert.equal(res.status, 200);
    assert.equal(selected, 'B2');
    assert.deepEqual(agent.exec.calls[0], ['-s', 'B2', 'shell', 'input', 'tap', '1', '2']);
  } finally { await agent.close(); }
});

test("timed-out or cancelled local approval cannot execute ADB", async () => {
  let signal, approve;
  const agent = await startAgent({ approvalTimeoutMs: 40, approveAction: action => { signal = action.signal; return new Promise(resolve => { approve = resolve; }); } });
  try {
    const res = await fetch(agent.url + '/action', { method: 'POST', headers: { ...auth, 'x-ultron-request-id': ACTION_ID }, body: JSON.stringify({ name: 'tap', args: { x: 1, y: 2 }, ...ACTION_PROOF('tap', { x: 1, y: 2 }) }) });
    assert.equal(res.status, 403);
    assert.equal(signal.aborted, true);
    approve(true); // a late approval is ignored after timeout
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(agent.exec.calls.length, 0);
  } finally { await agent.close(); }
});

test("the agent refuses to start without a strong token", () => {
  const exec = fakeExec();
  for (const token of ["", "short", "a".repeat(MIN_TOKEN_LENGTH - 1), null, undefined, 7]) {
    assert.throws(() => createDeviceAgent({ exec, token }), String(token));
  }
  assert.throws(() => createDeviceAgent({ exec: null, token: TOKEN }));
  assert.throws(() => createDeviceAgent({ exec, token: TOKEN, origins: ["*"] }));
  assert.throws(() => createDeviceAgent({ exec, token: TOKEN, serial: "a b" }));
  assert.throws(() => createDeviceAgent({ exec, token: TOKEN, serial: "a;id" }));
  assert.ok(createDeviceAgent({ exec, token: TOKEN, serial: "A1B2C3" }));
});

test("health needs the token and lists the allowed actions", async () => {
  const agent = await startAgent({ serial: "A1B2" });
  try {
    const denied = await fetch(agent.url + "/health");
    assert.equal(denied.status, 401);
    const wrong = await fetch(agent.url + "/health", { headers: { "x-ultron-agent-token": "b".repeat(TOKEN.length) } });
    assert.equal(wrong.status, 401);
    const ok = await fetch(agent.url + "/health", { headers: { "x-ultron-agent-token": TOKEN } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.protocol, 1);
    assert.deepEqual(body.actions, ["open_app", "screenshot", "tap", "swipe"]);
    assert.equal(body.serial, "A1B2");
    assert.equal(body.ok, true);
  } finally {
    await agent.close();
  }
});

test("a foreign browser origin is refused", async () => {
  const agent = await startAgent();
  try {
    const denied = await fetch(agent.url + "/health", { headers: { ...auth, origin: "https://evil.example" } });
    assert.equal(denied.status, 403);
    const allowed = await fetch(agent.url + "/health", { headers: { "x-ultron-agent-token": TOKEN, origin: DEFAULT_ORIGINS[0] } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), DEFAULT_ORIGINS[0]);
    const preflight = await fetch(agent.url + "/action", { method: "OPTIONS", headers: { origin: DEFAULT_ORIGINS[0] } });
    assert.equal(preflight.status, 204);
  } finally {
    await agent.close();
  }
});

test("an action runs through the injected exec", async () => {
  const agent = await startAgent();
  try {
    const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args: { x: 540, y: 1200 }, ...ACTION_PROOF("tap", { x: 540, y: 1200 }) }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } });
    assert.deepEqual(agent.exec.calls, [["shell", "input", "tap", "540", "1200"]]);
  } finally {
    await agent.close();
  }
});

test("a local denial blocks the device action before adb runs", async () => {
  const agent = await startAgent({ approveAction: async () => false });
  try {
    const args = { x: 10, y: 20 };
    const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /not approved locally/i);
    assert.equal(agent.exec.calls.length, 0);
  } finally { await agent.close(); }
});

test("unsigned, altered, or unverifiable proofs cannot prompt or execute", async () => {
  let prompts = 0;
  const agent = await startAgent({ verifyAction: async (proof) => proof.signature === "V".repeat(43), approveAction: async () => { prompts++; return true; } });
  try {
    const args = { x: 3, y: 4 };
    const valid = { name: "tap", args, ...ACTION_PROOF("tap", args) };
    const unsigned = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args }) });
    assert.equal(unsigned.status, 403);
    const forgedBrowserResult = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ ...valid, verified: true }) });
    assert.equal(forgedBrowserResult.status, 403, "a browser-supplied verified flag is ignored");
    assert.equal(prompts, 0);
    assert.equal(agent.exec.calls.length, 0);

    const matching = { ...valid, proof: { ...valid.proof, signature: "V".repeat(43) } };
    const ok = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify(matching) });
    assert.equal(ok.status, 200);
    assert.equal(prompts, 1);
    assert.equal(agent.exec.calls.length, 1);
  } finally { await agent.close(); }

  const unavailable = await startAgent({ verifyAction: async () => { throw new Error("network down"); } });
  try {
    const args = { x: 5, y: 6 };
    const response = await fetch(unavailable.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(response.status, 503);
    assert.equal(unavailable.exec.calls.length, 0);
  } finally { await unavailable.close(); }
});

test("a proof is verified again after PowerShell approval before adb", async () => {
  let checks = 0;
  let prompts = 0;
  const agent = await startAgent({ verifyAction: async () => ++checks === 1, approveAction: async () => { prompts++; return true; } });
  try {
    const args = { x: 7, y: 9 };
    const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(response.status, 403);
    assert.equal(checks, 2);
    assert.equal(prompts, 1);
    assert.equal(agent.exec.calls.length, 0, "ADB must not run when the post-prompt verification rejects");
  } finally { await agent.close(); }
});

test("the verification endpoint accepts only a complete proof and fails closed", async () => {
  let verifiedProof;
  const agent = await startAgent({ verifyAction: async (proof) => { verifiedProof = proof; return true; } });
  try {
    const args = { x: 7, y: 8 };
    const proof = ACTION_PROOF("tap", args).proof;
    const response = await fetch(agent.url + "/verify", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ proof }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, verified: true });
    assert.equal(verifiedProof.sub, "google-sub-test");
    assert.equal((await fetch(agent.url + "/verify", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ proof: { ...proof, round: 5 } }) })).status, 403);
    assert.equal((await fetch(agent.url + "/verify", { method: "POST", headers: auth, body: JSON.stringify({ proof }) })).status, 403);
  } finally { await agent.close(); }
});

test("a screenshot comes back as PNG text", async () => {
  const agent = await startAgent({ exec: fakeExec((argv) => ({ exitCode: 0, stdout: argv[0] === "exec-out" ? PNG : Buffer.alloc(0) })) });
  try {
    const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "screenshot", args: {}, ...ACTION_PROOF("screenshot", {}) }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.result.pngBase64, PNG.toString("base64"));
  } finally {
    await agent.close();
  }
});

test("bad requests are refused before adb runs", async () => {
  const agent = await startAgent();
  try {
    const cases = [
      [{ name: "shell", args: { cmd: "id" } }, 400],
      [{ name: "tap", args: { x: 1, y: 2, extra: 3 } }, 400],
      [{ name: "open_app", args: { packageName: "com.foo; id" } }, 400],
      [{ name: "open_app", args: { packageName: "com.foo\nid" } }, 400],
      [{ name: "tap", args: { x: -5, y: 2 } }, 400],
      [{ name: "__proto__", args: {} }, 400],
    ];
    for (const [payload, status] of cases) {
      const response = await fetch(agent.url + "/action", { method: "POST", headers: auth, body: JSON.stringify(payload) });
      assert.equal(response.status, status, JSON.stringify(payload));
    }
    const broken = await fetch(agent.url + "/action", { method: "POST", headers: auth, body: "{not json" });
    assert.equal(broken.status, 400);
    const wrongType = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "{}" });
    assert.equal(wrongType.status, 415);
    const big = await fetch(agent.url + "/action", { method: "POST", headers: auth, body: JSON.stringify({ name: "screenshot", args: {}, pad: "a".repeat(20_000) }) });
    assert.equal(big.status, 413);
    assert.equal(agent.exec.calls.length, 0);
  } finally {
    await agent.close();
  }
});

test("a failed adb step returns 502 without device text", async () => {
  const agent = await startAgent({ exec: fakeExec(() => ({ exitCode: 1, stdout: "", stderr: "error: device offline" })) });
  try {
    const args = { x: 1, y: 2 };
    const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(JSON.stringify(body).includes("offline"), false);
  } finally {
    await agent.close();
  }
});

test("only one action runs at a time", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const agent = await startAgent({ exec: fakeExec(() => gate.then(() => ({ exitCode: 0, stdout: Buffer.alloc(0) }))) });
  try {
    const args = { x: 1, y: 2 };
    const body = JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) });
    const first = fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body });
    assert.equal(second.status, 429);
    release();
    assert.equal((await first).status, 200);
  } finally {
    release();
    await agent.close();
  }
});

test("the adb runner reports exit codes, output, failures and timeouts", async () => {
  const exec = createAdbExec({ adbPath: process.execPath, timeoutMs: 15_000 });
  const ok = await exec(["-e", "process.stdout.write('ok')"]);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout.toString(), "ok");

  const failed = await exec(["-e", "process.exit(3)"]);
  assert.equal(failed.exitCode, 3);

  assert.equal((await exec(["-e", "id\0"])).exitCode, -3);
  assert.equal((await exec([])).exitCode, -3);

  const missing = createAdbExec({ adbPath: "/nonexistent/adb-for-test", timeoutMs: 1_000 });
  assert.equal((await missing(["devices"])).exitCode, -4);

  const slow = createAdbExec({ adbPath: process.execPath, timeoutMs: 100 });
  assert.equal((await slow(["-e", "setTimeout(() => {}, 2000)"])).exitCode, 124);
});

test("unknown routes and methods are refused", async () => {
  const agent = await startAgent();
  try {
    assert.equal((await fetch(agent.url + "/health", { headers: { "x-ultron-agent-token": TOKEN }, method: "POST" })).status, 404);
    assert.equal((await fetch(agent.url + "/action", { headers: { "x-ultron-agent-token": TOKEN } })).status, 404);
    assert.equal((await fetch(agent.url + "/../etc/passwd", { headers: { "x-ultron-agent-token": TOKEN } })).status, 404);
  } finally {
    await agent.close();
  }
});

test("a stalled request body times out with 408 and releases the lock", async () => {
  const agent = await startAgent({ bodyTimeoutMs: 100 });
  try {
    const headers = { ...auth, "content-length": "100" };
    const stalled = await rawRequest(agent.port, headers, "{", { end: false });
    try { stalled.req.destroy(); } catch {}
    assert.equal(stalled.status, 408);
    assert.match(stalled.body, /too long/i);

    // The lock must be free again after the timeout.
    const args = { x: 1, y: 2 };
    const after = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(after.status, 200);
    assert.deepEqual(agent.exec.calls, [["shell", "input", "tap", "1", "2"]]);
  } finally {
    await agent.close();
  }
});

test("a disconnected request releases the lock", async () => {
  const agent = await startAgent({ bodyTimeoutMs: 5_000 });
  try {
    const req = http.request({
      host: "127.0.0.1", port: agent.port, path: "/action", method: "POST",
      headers: { ...auth, "content-length": "100" },
    });
    req.on("error", () => {});
    req.write("{");
    await new Promise((resolve) => setTimeout(resolve, 60));
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const args = { x: 3, y: 4 };
    const after = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(after.status, 200);
  } finally {
    await agent.close();
  }
});

test("a repeated request id is refused, a new one runs", async () => {
  const agent = await startAgent();
  try {
    const args = { x: 7, y: 8 };
    const payload = JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) });
    const withId = { ...auth, "x-ultron-request-id": ACTION_ID };
    const first = await fetch(agent.url + "/action", { method: "POST", headers: withId, body: payload });
    assert.equal(first.status, 200);
    const duplicate = await fetch(agent.url + "/action", { method: "POST", headers: withId, body: payload });
    assert.equal(duplicate.status, 409);
    assert.match((await duplicate.json()).error, /already used/i);
    assert.equal(agent.exec.calls.length, 1, "the duplicate must not reach adb");

    const freshId = "dev-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const fresh = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": freshId }, body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args, freshId) }) });
    assert.equal(fresh.status, 200);
    assert.equal(agent.exec.calls.length, 2);
  } finally {
    await agent.close();
  }
});

test("a badly formed request id is a 400 before adb runs", async () => {
  const agent = await startAgent();
  try {
    for (const id of ["short", "has space here", "a".repeat(65), "bad/id"]) {
      const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": id }, body: JSON.stringify({ name: "tap", args: { x: 1, y: 2 } }) });
      assert.equal(response.status, 400, id);
    }
    assert.equal(agent.exec.calls.length, 0);
  } finally {
    await agent.close();
  }
});

test("the preflight allows every header the browser client really sends", async () => {
  const agent = await startAgent();
  try {
    const headerNames = await clientHeaderNames(agent.url);
    assert.ok(headerNames.includes("x-ultron-agent-token"), "the client sends the token header");
    assert.ok(headerNames.includes("x-ultron-request-id"), "the client sends the request id header");

    const preflight = await fetch(agent.url + "/action", {
      method: "OPTIONS",
      headers: {
        origin: DEFAULT_ORIGINS[0],
        "access-control-request-method": "POST",
        "access-control-request-headers": headerNames.join(","),
        "access-control-request-private-network": "true",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), DEFAULT_ORIGINS[0]);
    assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");
    const allowed = (preflight.headers.get("access-control-allow-headers") || "")
      .split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
    for (const name of headerNames) {
      assert.ok(allowed.includes(name), "the agent must allow the header " + name);
    }

    // The same preflight from an untrusted origin is still refused.
    const untrusted = await fetch(agent.url + "/action", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-headers": headerNames.join(",") },
    });
    assert.equal(untrusted.status, 403);
    assert.equal(untrusted.headers.get("access-control-allow-origin"), null);
  } finally {
    await agent.close();
  }
});

test("duplicate Host headers are a generic 400 in both orders", async () => {
  const agent = await startAgent();
  try {
    const good = "127.0.0.1:" + agent.port;
    const evil = "evil.example:" + agent.port;
    for (const hosts of [[good, evil], [evil, good]]) {
      const response = await rawGetTwoHosts(agent.port, hosts, TOKEN);
      assert.equal(response.status, 400, hosts.join(" then "));
      assert.match(response.body, /Bad request\./);
      assert.equal(response.body.includes("evil.example"), false, "the rejection does not echo a host value");
      assert.equal(response.body.includes(good), false, "the rejection does not echo a host value");
    }
    // One Host header still works.
    assert.equal((await rawGet(agent.port, good, TOKEN)).status, 200);
    assert.equal(agent.exec.calls.length, 0);
  } finally {
    await agent.close();
  }
});

test("the agent accepts only the local host and its own port", async () => {
  const agent = await startAgent();
  try {
    assert.equal((await rawGet(agent.port, "127.0.0.1:" + agent.port, TOKEN)).status, 200);
    assert.equal((await rawGet(agent.port, "localhost:" + agent.port, TOKEN)).status, 200);

    for (const host of [
      "evil.example:" + agent.port,
      "127.0.0.1:" + (agent.port + 1),
      "10.0.0.5:" + agent.port,
      "localhost",
      "user@127.0.0.1:" + agent.port,
      "127.0.0.1:" + agent.port + "@evil.example",
    ]) {
      const response = await rawGet(agent.port, host, TOKEN);
      assert.equal(response.status, 403, host);
      assert.match(response.body, /host is not allowed/i, host);
    }

    // A good host still needs the token.
    assert.equal((await rawGet(agent.port, "127.0.0.1:" + agent.port, "")).status, 401);
    assert.equal(agent.exec.calls.length, 0);
  } finally {
    await agent.close();
  }
});

test("round-4 device proofs are rejected by /verify and /action", async () => {
  const agent = await startAgent();
  try {
    const args = { x: 10, y: 20 };
    const round4Proof = { ...ACTION_PROOF("tap", args).proof, round: 4 };
    const verifyRes = await fetch(agent.url + "/verify", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ proof: round4Proof }),
    });
    assert.equal(verifyRes.status, 403);
    const actionRes = await fetch(agent.url + "/action", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ name: "tap", args, proof: round4Proof }),
    });
    assert.equal(actionRes.status, 403);
    assert.equal(agent.exec.calls.length, 0);
  } finally {
    await agent.close();
  }
});

test("createWorkerVerifier propagates 429 and 503 distinctly from 403, and caches short-lived positive checks", async () => {
  const proof = ACTION_PROOF("tap", { x: 1, y: 2 }).proof;
  let fetchCount = 0;
  const cachedVerifier = createWorkerVerifier("s".repeat(32), "https://worker.example", {
    cacheTtlMs: 10_000,
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ verified: true }), { status: 200 });
    },
  });
  assert.equal(await cachedVerifier(proof), true);
  assert.equal(await cachedVerifier(proof), true);
  assert.equal(fetchCount, 1, "repeated verification of identical valid proof reuses short-lived cache");

  const rejectedVerifier = createWorkerVerifier("s".repeat(32), "https://worker.example", {
    cacheTtlMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: "bad sig" } }), { status: 403 }),
  });
  assert.equal(await rejectedVerifier(proof), false);

  const limitedVerifier = createWorkerVerifier("s".repeat(32), "https://worker.example", {
    cacheTtlMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429, headers: { "retry-after": "60" } }),
  });
  await assert.rejects(() => limitedVerifier(proof), (err) => err.status === 429);

  const errorVerifier = createWorkerVerifier("s".repeat(32), "https://worker.example", {
    cacheTtlMs: 0,
    fetchImpl: async () => new Response("bad gateway", { status: 502 }),
  });
  await assert.rejects(() => errorVerifier(proof), (err) => err.status === 503);

  const agent429 = await startAgent({ verifyAction: limitedVerifier });
  try {
    const verifyRes = await fetch(agent429.url + "/verify", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ proof }),
    });
    assert.equal(verifyRes.status, 429);
    assert.equal(verifyRes.headers.get("retry-after"), "60");
    assert.match((await verifyRes.json()).error, /rate-limited/i);

    const res = await fetch(agent429.url + "/action", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ name: "tap", args: { x: 1, y: 2 }, proof }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "60");
    assert.match((await res.json()).error, /rate-limited/i);
    assert.equal(agent429.exec.calls.length, 0);
  } finally {
    await agent429.close();
  }

  // Temporary 503 failure must not be cached as rejected/verified, and /verify & /action return 503 (not 403).
  let tempStep = 0;
  const recoveringVerifier = createWorkerVerifier("s".repeat(32), "https://worker.example", {
    cacheTtlMs: 10_000,
    fetchImpl: async () => {
      tempStep += 1;
      return tempStep === 1
        ? new Response("upstream error", { status: 503 })
        : new Response(JSON.stringify({ verified: true }), { status: 200 });
    },
  });
  await assert.rejects(() => recoveringVerifier(proof), (err) => err.status === 503);
  assert.equal(await recoveringVerifier(proof), true);

  const agent503 = await startAgent({ verifyAction: errorVerifier });
  try {
    assert.equal((await fetch(agent503.url + "/verify", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ proof }),
    })).status, 503);
    assert.equal((await fetch(agent503.url + "/action", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ name: "tap", args: { x: 1, y: 2 }, proof }),
    })).status, 503);
    assert.equal(agent503.exec.calls.length, 0);
  } finally {
    await agent503.close();
  }
});

test("valid rounds 1..3 succeed and a signed round-4 proof cannot bypass the local agent", async () => {
  const secret = "worker-signing-secret-0123456789abcdef";
  const agent = await startAgent({ verifyAction: async () => true }); // simulates an old Worker returning verified=true
  try {
    const args = { x: 15, y: 25 };
    for (const round of [1, 2, 3]) {
      const id = `dev-0000000${round}-2222-3333-4444-555555555555`;
      const expiresAt = Date.now() + 60_000;
      const signature = await signDeviceAction(secret, { id, name: "device_tap", args, round, expiresAt, sub: "google-sub-test" });
      const proof = { id, name: "device_tap", args, round, expiresAt, sub: "google-sub-test", signature };
      const verifyRes = await fetch(agent.url + "/verify", {
        method: "POST",
        headers: { ...auth, "x-ultron-request-id": id },
        body: JSON.stringify({ proof }),
      });
      assert.equal(verifyRes.status, 200, "round " + round + " verify");
      const actionRes = await fetch(agent.url + "/action", {
        method: "POST",
        headers: { ...auth, "x-ultron-request-id": id },
        body: JSON.stringify({ name: "tap", args, proof }),
      });
      assert.equal(actionRes.status, 200, "round " + round + " action");
    }
    assert.equal(agent.exec.calls.length, 3);

    const id4 = "dev-00000004-2222-3333-4444-555555555555";
    const expiresAt4 = Date.now() + 60_000;
    const sig4 = await signDeviceAction(secret, { id: id4, name: "device_tap", args, round: 4, expiresAt: expiresAt4, sub: "google-sub-test" });
    const signedRound4 = { id: id4, name: "device_tap", args, round: 4, expiresAt: expiresAt4, sub: "google-sub-test", signature: sig4 };
    assert.equal((await fetch(agent.url + "/verify", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": id4 },
      body: JSON.stringify({ proof: signedRound4 }),
    })).status, 403);
    assert.equal((await fetch(agent.url + "/action", {
      method: "POST",
      headers: { ...auth, "x-ultron-request-id": id4 },
      body: JSON.stringify({ name: "tap", args, proof: signedRound4 }),
    })).status, 403);
    assert.equal(agent.exec.calls.length, 3, "round-4 proof must execute zero commands");
  } finally {
    await agent.close();
  }
});

test("the serial selected on connect stays pinned through approval, execution and reconnect", async () => {
  let current = "A1";
  let approvedSerial;
  const exec = fakeExec(argv => ({ exitCode: 0, stdout: Buffer.from(argv[0] === "devices" ? current + "\tdevice\n" : "") }));
  const agent = await startAgent({ exec, probeDevice: preferred => probeAdbDevice(exec, preferred), approveAction: async ({ serial }) => { approvedSerial = serial; return true; } });
  try {
    assert.equal((await (await fetch(agent.url + "/health", { headers: auth })).json()).serial, "A1");
    const args = { x: 1, y: 2 };
    const res = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", { y: 2, x: 1 }) }) });
    assert.equal(res.status, 200);
    assert.equal(approvedSerial, "A1");
    assert.deepEqual(exec.calls[2], ["-s", "A1", "shell", "input", "tap", "1", "2"]);
    current = "B2";
    assert.equal((await (await fetch(agent.url + "/health", { headers: auth })).json()).adbReady, false);
  } finally { await agent.close(); }
});

test("terminal approval denies EOF and cancellation and requires an explicit yes", { timeout: 2000 }, async () => {
  for (const answer of ["yes", "n", "eof", "cancel"]) {
    const stdin = new PassThrough();
    const controller = new AbortController();
    const approved = approveInTerminal({ name: "tap", args: { x: 1, y: 2 }, signal: controller.signal }, stdin, new PassThrough());
    if (answer === "cancel") controller.abort();
    else if (answer === "eof") stdin.end();
    else stdin.write(answer + "\n");
    assert.equal(await approved, answer === "yes");
    assert.equal(stdin.listenerCount("data"), 0, "prompt released the terminal");
    stdin.destroy();
  }
});

test("closing the browser request cancels the local prompt without ADB and releases the lock", { timeout: 3500 }, async () => {
  let start, cancel;
  const started = new Promise(resolve => { start = resolve; });
  const stopped = new Promise(resolve => { cancel = resolve; });
  let count = 0;
  const agent = await startAgent({ approveAction: async ({ signal }) => {
    if (++count > 1) return true;
    signal.addEventListener("abort", cancel, { once: true });
    start();
    await stopped;
    return true; // even if a late answer is positive, the request has gone away
  } });
  const args = { x: 1, y: 2 };
  const action = (id, signal) => fetch(agent.url + "/action", {
    method: "POST", headers: { ...auth, "x-ultron-request-id": id }, signal,
    body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args, id) }),
  });
  try {
    const controller = new AbortController();
    const pending = action(ACTION_ID, controller.signal);
    await started;
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await stopped;
    assert.equal(agent.exec.calls.length, 0);
    assert.equal((await action("dev-aaaaaaaa-2222-3333-4444-555555555555")).status, 200);
    assert.equal(agent.exec.calls.length, 1);
  } finally { await agent.close(); }
});

test("post-approval verification cannot use a cached positive proof", async () => {
  let checks = 0;
  const verifyAction = createWorkerVerifier("v".repeat(32), "https://worker.test", {
    fetchImpl: async () => ++checks === 1 ? Response.json({ verified: true }) : new Response(null, { status: 403 }),
  });
  const agent = await startAgent({ verifyAction });
  try {
    const args = { x: 1, y: 2 };
    const response = await fetch(agent.url + "/action", { method: "POST", headers: { ...auth, "x-ultron-request-id": ACTION_ID },
      body: JSON.stringify({ name: "tap", args, ...ACTION_PROOF("tap", args) }) });
    assert.equal(response.status, 403);
    assert.equal(checks, 2);
    assert.equal(agent.exec.calls.length, 0);
  } finally { await agent.close(); }
});

test("smoke --check requires an authorized phone and only reads health", async () => {
  let device = { ready: false, status: "unauthorized" };
  let verificationCalls = 0;
  const agent = await startAgent({
    probeDevice: async () => device,
    verifyAction: async () => { verificationCalls++; return false; },
  });
  const check = () => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../device-agent/smoke.mjs", import.meta.url)), "--check"], {
      env: { ...process.env, ULTRON_AGENT_TOKEN: TOKEN, ULTRON_AGENT_URL: agent.url, ULTRON_DEVICE_SIGNING_SECRET: "" },
      timeout: 10000,
    });
  try {
    await assert.rejects(check(), error => error.code === 1 && /FAIL +health +unauthorized/.test(error.stdout));
    device = { ready: true, status: "ready", serial: "A1" };
    const { stdout } = await check();
    assert.match(stdout, /PASS +health +ADB device ready/);
    assert.ok(!stdout.includes(TOKEN));
    assert.equal(verificationCalls, 0);
    assert.deepEqual(agent.exec.calls, []);
  } finally { await agent.close(); }
});
