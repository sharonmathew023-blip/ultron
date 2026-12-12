// Run with:  node --test tests/device-agent.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createDeviceAgent, DEFAULT_ORIGINS, MIN_TOKEN_LENGTH } from "../device-agent/agent.js";
import { createAdbExec } from "../device-agent/adb.js";

const TOKEN = "test-token-" + "a".repeat(40);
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
  const server = createDeviceAgent({ exec, token: TOKEN, origins: options.origins || DEFAULT_ORIGINS, serial: options.serial || "" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    exec,
    url: "http://127.0.0.1:" + port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const auth = { "content-type": "application/json", "x-ultron-agent-token": TOKEN };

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
    const response = await fetch(agent.url + "/action", { method: "POST", headers: auth, body: JSON.stringify({ name: "tap", args: { x: 540, y: 1200 } }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } });
    assert.deepEqual(agent.exec.calls, [["shell", "input", "tap", "540", "1200"]]);
  } finally {
    await agent.close();
  }
});

test("a screenshot comes back as PNG text", async () => {
  const agent = await startAgent({ exec: fakeExec((argv) => ({ exitCode: 0, stdout: argv[0] === "exec-out" ? PNG : Buffer.alloc(0) })) });
  try {
    const response = await fetch(agent.url + "/action", { method: "POST", headers: auth, body: JSON.stringify({ name: "screenshot", args: {} }) });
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
    const response = await fetch(agent.url + "/action", { method: "POST", headers: auth, body: JSON.stringify({ name: "tap", args: { x: 1, y: 2 } }) });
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
    const body = JSON.stringify({ name: "tap", args: { x: 1, y: 2 } });
    const first = fetch(agent.url + "/action", { method: "POST", headers: auth, body });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await fetch(agent.url + "/action", { method: "POST", headers: auth, body });
    assert.equal(second.status, 429);
    release();
    assert.equal((await first).status, 200);
  } finally {
    release();
    await agent.close();
  }
});

test("the adb runner reports exit codes, output, failures and timeouts", async () => {
  const exec = createAdbExec({ adbPath: process.execPath, timeoutMs: 5_000 });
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
