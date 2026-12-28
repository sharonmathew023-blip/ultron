// Run with:  node --test worker.test.mjs
// Needs worker.js and skill-rules.js in the same folder. Node 20+.
//
// worker.js is loaded as-is, except the timing constants are shrunk in a temporary
// copy so the timeout and backoff tests take milliseconds instead of seconds.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let source = fs.readFileSync(path.join(here, "worker.js"), "utf8");
const shrink = (name, value) => {
  const re = new RegExp(`const ${name} = [0-9_]+;`);
  assert.ok(re.test(source), `constant ${name} not found in worker.js`);
  source = source.replace(re, `const ${name} = ${value};`);
};
shrink("HEADERS_TIMEOUT_MS", 300);
shrink("BACKOFF_BASE_MS", 20);
shrink("BACKOFF_MAX_MS", 100);
shrink("MIN_ATTEMPT_MS", 50);
shrink("TOTAL_BUDGET_MS", 5000);
source += `
export { callGemini, callGeminiJson, callGroqFallback, makeHealth, memCooldowns, redact, errorBody, toOpenAIStream, toPublicOpenAIStream, toComposioAgentStream, buildModelChain, readStreamTextLimited, verifyGoogleIdToken, detectImageGenerationRequest, detectImageEditRequest, userStoreKey, validateUserMemory, validateConversationArchive, isAllowedBrowseUrl, readPublicPageForAgent, normalizeComposioRedirectUrl, validateMcpArguments, verifyDeviceActionProof, createComposioMcpClient };
export function __reset() { memCooldowns.clear(); kvCooldownCache = { at: 0, map: {} }; }
export function __resetJwks() { googleJwksCache = null; googleJwksExpiresAt = 0; googleJwksFetchedAt = 0; googleJwksInflight = null; }
`;
const tmpFile = path.join(here, ".worker.under-test.mjs");
fs.writeFileSync(tmpFile, source);
process.on("exit", () => { try { fs.unlinkSync(tmpFile); } catch {} });
const W = await import(pathToFileURL(tmpFile).href);

test("MCP consumes matching SSE responses without waiting for server EOF, and negotiates version", async () => {
  const original = globalThis.fetch;
  let canceled = 0;
  const requests = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const rpc = JSON.parse(init.body);
      requests.push({ rpc, headers: init.headers, redirect: init.redirect });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      const result = rpc.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: "GITHUB_READ" }] };
      const enc = new TextEncoder();
      const stream = new ReadableStream({ start(c) {
        c.enqueue(enc.encode(': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'));
        c.enqueue(enc.encode('data: ' + JSON.stringify({ jsonrpc: '2.0', id: 999, result: {} }) + '\r\n\r\n'));
        const msg = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
        c.enqueue(enc.encode('data: ' + msg + '\r'));
        c.enqueue(enc.encode('\n\r\n'));
        // Intentionally does not close: correct behavior returns the response immediately.
      }, cancel() { canceled++; } });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'MCP-Session-Id': 'test-session' } });
    };
    const client = await W.createComposioMcpClient('ck_test_transport_0123456789', { deadlineAt: Date.now() + 1500 });
    assert.deepEqual(await client.listTools(), [{ name: 'GITHUB_READ' }]);
    assert.equal(requests[1].headers['MCP-Protocol-Version'], '2025-06-18');
    assert.equal(requests[2].headers['MCP-Session-Id'], 'test-session');
    assert.equal(requests.every(r => r.redirect === 'error'), true);
    assert.equal(canceled, 2);
  } finally { globalThis.fetch = original; }
});

test("MCP rejects mismatched and empty RPC responses, and does not leak HTTP error bodies", async () => {
  const original = globalThis.fetch;
  const key = 'ck_test_transport_secret_0123456789';
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }));
    await assert.rejects(W.createComposioMcpClient(key), /mismatched/);
    globalThis.fetch = async () => new Response(null, { status: 202 });
    await assert.rejects(W.createComposioMcpClient(key), /unreadable/);
    globalThis.fetch = async () => new Response('reflected credential ' + key, { status: 401 });
    await assert.rejects(W.createComposioMcpClient(key), error => error.message.includes('HTTP 401') && !error.message.includes(key));
  } finally { globalThis.fetch = original; }
});

test("MCP arguments are checked against a strict server-side schema", () => {
  const schema = { type: "object", properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 10 } }, required: ["query"], additionalProperties: false };
  assert.doesNotThrow(() => W.validateMcpArguments(schema, { query: "issues", limit: 5 }));
  for (const args of [{}, { query: 5 }, { query: "", limit: 1 }, { query: "issues", limit: 11 }, { query: "issues", admin: true }]) {
    assert.throws(() => W.validateMcpArguments(schema, args));
  }
});

test("the local-agent verification endpoint authenticates its caller and checks the full signed proof", async () => {
  const proof = { id: "dev-11111111-2222-3333-4444-555555555555", name: "device_tap", args: { x: 3, y: 4 }, round: 2, expiresAt: Date.now() + 60_000, sub: "user-verified-1" };
  proof.signature = await W.signDeviceAction("test-device-signing-secret-0123456789", proof);
  const env = { ULTRON_DEVICE_SIGNING_SECRET: "test-device-signing-secret-0123456789", ULTRON_DEVICE_AGENT_VERIFY_SECRET: "local-agent-verification-secret-0123456789" };
  const call = (body, authorization = "Bearer " + env.ULTRON_DEVICE_AGENT_VERIFY_SECRET, envOverride = env) => W.default.fetch(new Request("https://worker.test/device/verify", { method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" }, body: JSON.stringify(body) }), envOverride, { waitUntil() {} });
  assert.deepEqual(await (await call(proof)).json(), { verified: true });
  assert.equal((await call(proof, "Bearer " + "x".repeat(40))).status, 401);
  for (const altered of [
    { ...proof, id: "dev-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    { ...proof, name: "device_open_app", args: { packageName: "com.android.settings" } },
    { ...proof, args: { x: 9, y: 4 } },
    { ...proof, round: 3 },
    { ...proof, expiresAt: proof.expiresAt + 1 },
    { ...proof, sub: "another-user" },
    { ...proof, unexpected: true },
  ]) assert.equal((await call(altered)).status, 403);
  assert.equal((await call(proof, "Bearer " + env.ULTRON_DEVICE_AGENT_VERIFY_SECRET, { ...env, ULTRON_DEVICE_SIGNING_SECRET: undefined })).status, 503);
  assert.equal((await call(proof, "Bearer " + env.ULTRON_DEVICE_AGENT_VERIFY_SECRET, { ...env, ULTRON_DEVICE_AGENT_VERIFY_SECRET: undefined })).status, 503);
});

test("Durable Object replay claims are atomic, expire, and fail closed on storage errors", async () => {
  const records = new Map();
  let tail = Promise.resolve();
  let failStorage = false;
  const storage = {
    transaction(callback) {
      const run = tail.then(async () => {
        if (failStorage) throw new Error("storage unavailable");
        const tx = {
          list: async ({ prefix, limit, startAfter }) => new Map([...records].filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit)),
          get: async key => records.get(key),
          put: async (key, value) => records.set(key, value),
          delete: async key => records.delete(key),
        };
        return callback(tx);
      });
      tail = run.catch(() => {});
      return run;
    },
  };
  const guard = new W.DeviceReplayGuard({ storage });
  const claim = id => guard.fetch(new Request("https://guard.test/claim", { method: "POST", body: JSON.stringify({ id }) }));
  const id = "dev-11111111-2222-3333-4444-555555555555";
  const results = await Promise.all([claim(id), claim(id)]);
  assert.deepEqual((await Promise.all(results.map(async response => (await response.json()).fresh))).sort(), [false, true]);
  assert.equal((await (await claim(id)).json()).fresh, false, "duplicate claim remains rejected");
  records.set("device-action:v1:dev-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", { expiresAt: Date.now() - 1 });
  const expiredId = "dev-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  assert.equal((await (await claim(expiredId)).json()).fresh, true, "expired IDs can be claimed again");
  failStorage = true;
  assert.equal((await claim("dev-bbbbbbbb-cccc-dddd-eeee-ffffffffffff")).status, 503);
});

test("every individual Composio execution is checked against its fetched trusted schema", async () => {
  const targetSchema = { type: "object", properties: { owner: { type: "string", minLength: 1 } }, required: ["owner"], additionalProperties: false };
  const metaTools = [
    { name: "COMPOSIO_GET_TOOL_SCHEMAS", inputSchema: { type: "object", properties: { tool_slugs: { type: "array", items: { type: "string" } } }, required: ["tool_slugs"], additionalProperties: false } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object", properties: { tools: { type: "array", items: { type: "object", properties: { tool_slug: { type: "string" }, arguments: { type: "object", additionalProperties: true } }, required: ["tool_slug", "arguments"], additionalProperties: false } } }, required: ["tools"], additionalProperties: false } },
  ];
  async function execute(argumentsValue, { provideSchema = true } = {}) {
    const calls = [];
    let modelRound = 0;
    const { token } = await authSetup({ onFetch: async (url, init) => {
      if (url === "https://connect.composio.dev/mcp") {
        const rpc = JSON.parse(init.body);
        if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200, headers: { "MCP-Session-Id": "test-session" } });
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: metaTools } }), { status: 200 });
        if (rpc.method === "tools/call") {
          calls.push(rpc.params.name);
          const result = rpc.params.name === "COMPOSIO_GET_TOOL_SCHEMAS"
            ? { structuredContent: { tools: provideSchema ? [{ tool_slug: "GITHUB_MCP_GET_ME", input_schema: targetSchema }] : [] } }
            : { structuredContent: { ok: true } };
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), { status: 200 });
        }
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        modelRound++;
        const part = modelRound === 1
          ? { functionCall: { name: "COMPOSIO_GET_TOOL_SCHEMAS", args: { tool_slugs: ["GITHUB_MCP_GET_ME"] } } }
          : modelRound === 2
            ? { functionCall: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { tools: [{ tool_slug: "GITHUB_MCP_GET_ME", arguments: argumentsValue }] } } }
            : { text: "Finished." };
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [part] } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error("unexpected fetch " + url);
    } });
    const response = await W.default.fetch(new Request("https://worker.test/chat/completions", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "auto", enableTools: true, composioSessionId: "test-session", messages: [{ role: "user", content: "read profile" }] }),
    }), { GOOGLE_CLIENT_ID: CLIENT_ID, ULTRON_OWNER_EMAIL: "owner@example.com", GEMINI_API_KEY: FAKE_KEY, COMPOSIO_API_KEY: "ck_test_1234567890", DEFAULT_MODEL: "model-a", ULTRON_USER_LIMITER: { limit: async () => ({ success: true }) }, ULTRON_IP_LIMITER: { limit: async () => ({ success: true }) } }, { waitUntil() {} });
    return { response, calls };
  }

  const good = await execute({ owner: "octocat" });
  assert.equal(good.response.status, 200, await good.response.clone().text());
  assert.deepEqual(good.calls, ["COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_MULTI_EXECUTE_TOOL"]);
  for (const malformed of [{ owner: 7 }, { owner: "octocat", unexpected: true }, {}]) {
    const result = await execute(malformed);
    assert.equal(result.response.status, 200);
    assert.deepEqual(result.calls, ["COMPOSIO_GET_TOOL_SCHEMAS"], "malformed per-tool arguments must not be sent to Composio");
  }
  const missingSchema = await execute({ owner: "octocat" }, { provideSchema: false });
  assert.deepEqual(missingSchema.calls, ["COMPOSIO_GET_TOOL_SCHEMAS"], "no per-tool schema means no execution");
});

const FAKE_KEY = "AIzaSyD-FAKEFAKEFAKEFAKEFAKEFAKE12345";
const enc = new TextEncoder();
const sse = (text, extra = {}) =>
  `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, ...extra }] })}\n\n`;

// --- mock Gemini -----------------------------------------------------------
const realFetch = globalThis.fetch;
let calls = [];
let script = {};
const logs = [];
const origWarn = console.warn, origError = console.error;

function okStream(parts) {
  let i = 0;
  return new Response(new ReadableStream({
    async pull(ctl) {
      if (i >= parts.length) { ctl.close(); return; }
      await new Promise((r) => setTimeout(r, 5));
      ctl.enqueue(enc.encode(parts[i++]));
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}
const ok = (...texts) => () => okStream(texts.map((t, i) => sse(t, i === texts.length - 1 ? { finishReason: "STOP" } : {})));
const httpError = (status, message, { headers = {}, extra = {} } = {}) => () =>
  new Response(JSON.stringify({ error: { code: status, message, ...extra } }), { status, headers: { "Content-Type": "application/json", ...headers } });
const hang = () => (init) => new Promise((_, reject) =>
  init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
const errorFrameIn200 = (code, message) => () => okStream([`data: ${JSON.stringify({ error: { code, message } })}\n\n`]);

function install(map) {
  script = map;
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const model = /models\/([^:]+):/.exec(String(url))[1];
    calls.push(model);
    const steps = script[model];
    assert.ok(steps, `unexpected call to ${model}`);
    const n = calls.filter((m) => m === model).length - 1;
    const step = Array.isArray(steps) ? steps[Math.min(n, steps.length - 1)] : steps;
    return step(init);
  };
}
const count = (model) => calls.filter((m) => m === model).length;

async function drain(result) {
  assert.ok(result.res, "expected an answer, got: " + JSON.stringify(result.error));
  const reader = W.toOpenAIStream(result.res.body, result.model).getReader();
  const dec = new TextDecoder();
  let raw = "";
  for (;;) { const { value, done } = await reader.read(); if (done) break; raw += dec.decode(value, { stream: true }); }
  return raw.split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(5))).map((o) => o.choices?.[0]?.delta?.content || "").join("");
}

const chain = ["model-a", "model-b", "model-c"];
const run = (c = chain) => W.callGemini(c, "{}", FAKE_KEY, W.makeHealth({}, undefined));
const cooldownSeconds = (m) => Math.round(((W.memCooldowns.get(m) || 0) - Date.now()) / 1000);

test.beforeEach(() => {
  W.__reset();
  logs.length = 0;
  console.warn = (...a) => logs.push(a.join(" "));
  console.error = (...a) => logs.push(a.join(" "));
});
test.afterEach(() => { globalThis.fetch = realFetch; console.warn = origWarn; console.error = origError; });

// --- the happy path --------------------------------------------------------
test("healthy: first model answers, nothing rests, text streams through", async () => {
  install({ "model-a": ok("Hello", " world") });
  const r = await run();
  assert.equal(r.model, "model-a");
  assert.deepEqual(r.tried, ["model-a"]);
  assert.equal(await drain(r), "Hello world");
  assert.equal(W.memCooldowns.size, 0);
});

// --- 429 -------------------------------------------------------------------
test("429: skips to the next model with no retries, and the model rests for Google's hinted delay", async () => {
  install({
    "model-a": httpError(429, "Quota exceeded", { extra: { details: [{ retryDelay: "34s" }] } }),
    "model-b": ok("from b"),
  });
  // put the hint in the body shape Google really uses
  script["model-a"] = () => new Response(JSON.stringify({ error: { code: 429, message: "Quota exceeded", details: [{ "@type": "RetryInfo", "retryDelay": "34s" }] } }), { status: 429 });
  const r = await run();
  assert.equal(r.model, "model-b");
  assert.equal(count("model-a"), 1, "429 must not be retried on the same model");
  const s = cooldownSeconds("model-a");
  assert.ok(s >= 30 && s <= 35, `cooldown was ${s}s, expected about 34s`);
  assert.equal(await drain(r), "from b");

  // next request never touches the resting model
  install({ "model-a": ok("should not be called"), "model-b": ok("from b again") });
  const again = await run();
  assert.equal(again.model, "model-b");
  assert.equal(count("model-a"), 0, "a resting model must be skipped");
});

test("429 with a Retry-After header uses that header", async () => {
  install({ "model-a": httpError(429, "slow down", { headers: { "Retry-After": "42" } }), "model-b": ok("b") });
  await run();
  const s = cooldownSeconds("model-a");
  assert.ok(s >= 40 && s <= 43, `cooldown was ${s}s`);
});

test("429 with no hint falls back to the 60s default", async () => {
  install({ "model-a": httpError(429, "slow down"), "model-b": ok("b") });
  await run();
  const s = cooldownSeconds("model-a");
  assert.ok(s >= 58 && s <= 61, `cooldown was ${s}s`);
});

// --- 503 -------------------------------------------------------------------
test("503: retries with exponential backoff, then falls back and rests the model", async () => {
  install({ "model-a": httpError(503, "The model is overloaded"), "model-b": ok("from b") });
  const t0 = Date.now();
  const r = await run();
  const elapsed = Date.now() - t0;
  assert.equal(r.model, "model-b");
  assert.equal(count("model-a"), 3, "503 gets three attempts");
  assert.ok(elapsed >= 25, `expected backoff pauses, only ${elapsed}ms passed`);
  const s = cooldownSeconds("model-a");
  assert.ok(s >= 28 && s <= 31, `cooldown was ${s}s, expected about 30s`);

  install({ "model-a": ok("nope"), "model-b": ok("b2") });
  await run();
  assert.equal(count("model-a"), 0);
});

test("503 that recovers on retry stays on the same model and sets no cooldown", async () => {
  install({ "model-a": [httpError(503, "busy"), ok("recovered")], "model-b": ok("b") });
  const r = await run();
  assert.equal(r.model, "model-a");
  assert.equal(count("model-a"), 2);
  assert.equal(count("model-b"), 0);
  assert.equal(W.memCooldowns.size, 0);
  assert.equal(await drain(r), "recovered");
});

test("503 error frame inside a 200 stream is treated like a 503", async () => {
  install({ "model-a": errorFrameIn200(503, "The model is overloaded"), "model-b": ok("from b") });
  const r = await run();
  assert.equal(r.model, "model-b");
  assert.equal(count("model-a"), 3);
  assert.equal(await drain(r), "from b");
});

test("backoff waits grow: attempt 2 waits at least as long as attempt 1's ceiling floor", async () => {
  const stamps = [];
  install({ "model-a": () => { stamps.push(Date.now()); return httpError(503, "busy")(); }, "model-b": ok("b") });
  await run();
  const gap1 = stamps[1] - stamps[0], gap2 = stamps[2] - stamps[1];
  assert.ok(gap1 >= 8, `first pause ${gap1}ms`);
  assert.ok(gap2 >= 18, `second pause ${gap2}ms should be longer than the first ceiling floor`);
});

// --- timeout ---------------------------------------------------------------
test("timeout: aborts a stalled model, moves on without retrying it, and rests it", async () => {
  install({ "model-a": hang(), "model-b": ok("from b") });
  const t0 = Date.now();
  const r = await run();
  const elapsed = Date.now() - t0;
  assert.equal(r.model, "model-b");
  assert.equal(count("model-a"), 1, "a stalled model is not retried");
  assert.ok(elapsed >= 280 && elapsed < 2000, `elapsed ${elapsed}ms`);
  const s = cooldownSeconds("model-a");
  assert.ok(s >= 18 && s <= 21, `cooldown was ${s}s, expected about 20s`);
});

test("timeout while waiting for the first stream event also counts", async () => {
  // headers arrive, but no event ever follows
  const stall = (init) => new Promise((resolve) => {
    const body = new ReadableStream({
      start(ctl) { init.signal.addEventListener("abort", () => ctl.error(Object.assign(new Error("aborted"), { name: "AbortError" }))); },
    });
    resolve(new Response(body, { status: 200 }));
  });
  install({ "model-a": () => stall, "model-b": ok("from b") });
  script["model-a"] = (init) => stall(init);
  const r = await run();
  assert.equal(r.model, "model-b");
  assert.equal(count("model-a"), 1);
});

// --- invalid key -----------------------------------------------------------
for (const [label, status, message] of [
  ["400 API key not valid", 400, `API key not valid. Please pass a valid API key. (key=${FAKE_KEY})`],
  ["401 unauthorized", 401, "Request had invalid authentication credentials."],
  ["403 permission denied", 403, `Your API key was reported as leaked: ${FAKE_KEY}`],
]) {
  test(`invalid key (${label}): clear server-setup error, no other model tried, no cooldown, no secret leaked`, async () => {
    const extra = status === 400 ? { details: [{ reason: "API_KEY_INVALID" }] } : {};
    install({ "model-a": httpError(status, message, { extra }), "model-b": ok("must not run") });
    const r = await run();
    assert.ok(r.error, "should be an error");
    assert.equal(r.error.status, 503);
    assert.match(r.error.message, /GEMINI_API_KEY/);
    assert.ok(!r.error.message.includes(FAKE_KEY), "key must not appear in the client message");
    assert.ok(!/not valid|leaked/i.test(r.error.message), "upstream wording must not be echoed");
    assert.equal(calls.length, 1, "switching models cannot fix a bad key");
    assert.equal(W.memCooldowns.size, 0, "a bad key must not rest healthy models");
    assert.ok(!logs.join("\n").includes(FAKE_KEY), "key must not appear in logs");
  });
}

test("a normal 400 (bad request) is returned as is and does not fall through to other models", async () => {
  install({ "model-a": httpError(400, "Invalid JSON payload received."), "model-b": ok("must not run") });
  const r = await run();
  assert.equal(r.error.status, 400);
  assert.equal(calls.length, 1);
  assert.equal(W.memCooldowns.size, 0);
});

// --- retired model ---------------------------------------------------------
test("404 retired model: next model immediately, long rest", async () => {
  install({ "model-a": httpError(404, "models/model-a is not found"), "model-b": ok("from b") });
  const r = await run();
  assert.equal(r.model, "model-b");
  assert.equal(count("model-a"), 1);
  const s = cooldownSeconds("model-a");
  assert.ok(s >= 595 && s <= 601, `cooldown was ${s}s`);
});

// --- everything fails ------------------------------------------------------
test("all models fail: generic busy error contains no internal model IDs, no secrets in the message or logs", async () => {
  install({
    "model-a": httpError(503, `overloaded (https://x.test/v1?key=${FAKE_KEY})`),
    "model-b": httpError(429, "quota"),
    "model-c": httpError(503, `still overloaded, header x-goog-api-key: ${FAKE_KEY}`),
  });
  const r = await run();
  assert.ok(r.error);
  assert.equal(r.error.status, 503);
  for (const m of chain) assert.doesNotMatch(r.error.message, new RegExp(m));
  assert.ok(!r.error.message.includes(FAKE_KEY));
  assert.ok(!logs.join("\n").includes(FAKE_KEY));
  assert.ok(r.error.retryAfter);
});

test("when every model is resting, they are all still tried (soonest to wake first) with one attempt each", async () => {
  const now = Date.now();
  W.memCooldowns.set("model-a", now + 50_000);
  W.memCooldowns.set("model-b", now + 10_000);
  W.memCooldowns.set("model-c", now + 30_000);
  install({ "model-a": httpError(503, "busy"), "model-b": httpError(503, "busy"), "model-c": ok("from c") });
  const r = await run();
  assert.deepEqual(calls, ["model-b", "model-c"].slice(0, calls.length));
  assert.equal(r.model, "model-c");
  assert.equal(count("model-b"), 1, "resting models get a single attempt");
});

test("a rested model that answers again is released from cooldown", async () => {
  W.memCooldowns.set("model-a", Date.now() + 20_000);
  install({ "model-a": ok("back"), "model-b": ok("b") });
  const r = await run(["model-a"]);
  assert.equal(r.model, "model-a");
  assert.ok(!W.memCooldowns.has("model-a"));
});

// --- persistent cooldown ---------------------------------------------------
function fakeKV() {
  const store = new Map();
  return {
    store, puts: 0,
    async get(key, type) { const v = store.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key, value) { this.puts++; store.set(key, value); },
  };
}

test("persistent cooldown: a new isolate learns about a resting model from KV", async () => {
  const kv = fakeKV();
  const env = { ULTRON_STATE: kv };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  await W.makeHealth(env, ctx).mark("model-a", 45_000, "rate-limited");
  await Promise.all(waits);
  assert.equal(kv.puts, 1);

  W.__reset(); // simulates a fresh Worker isolate: memory is empty
  assert.equal(W.memCooldowns.size, 0);
  const health = W.makeHealth(env, ctx);
  await health.load();
  assert.deepEqual(health.order(chain), ["model-b", "model-c", "model-a"]);
});

test("persistent cooldown: KV failures never break chat", async () => {
  const broken = { async get() { throw new Error("kv down"); }, async put() { throw new Error("kv down"); } };
  install({ "model-a": httpError(503, "busy"), "model-b": ok("still works") });
  const r = await W.callGemini(chain, "{}", FAKE_KEY, W.makeHealth({ ULTRON_STATE: broken }, undefined));
  assert.equal(r.model, "model-b");
  assert.equal(await drain(r), "still works");
});

test("without KV the Worker uses memory and says so", () => {
  assert.equal(W.makeHealth({}, undefined).persistent, false);
  assert.equal(W.makeHealth({ ULTRON_STATE: fakeKV() }, undefined).persistent, true);
});

// --- redaction -------------------------------------------------------------
test("redact removes API keys, key= params, goog headers, bearer tokens and ck_ keys", () => {
  const dirty = `a ${FAKE_KEY} b https://h/x?key=${FAKE_KEY}&z=1 x-goog-api-key: ${FAKE_KEY} Authorization: Bearer abcdefghijklmnop1234 ck_abcdefghij12345`;
  const clean = W.redact(dirty);
  assert.ok(!clean.includes(FAKE_KEY));
  assert.ok(!clean.includes("abcdefghijklmnop1234"));
  assert.ok(!clean.includes("ck_abcdefghij12345"));
  assert.match(clean, /z=1/);
});

test("every error body is redacted", () => {
  const body = W.errorBody(502, `boom ${FAKE_KEY}`);
  assert.ok(!JSON.stringify(body).includes(FAKE_KEY));
  assert.equal(body.error.code, 502);
});

// --- tool-agent path (JSON calls) -----------------------------------------
const jsonOk = (text) => () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
const jsonUrlModel = (url) => /models\/([^:]+):/.exec(String(url))[1];

test("agent path: 429 falls to the next model, rests it, and invalid key is handled the same way", async () => {
  globalThis.fetch = async (url) => {
    const m = jsonUrlModel(url);
    return m === "model-a" ? httpError(429, "quota")() : jsonOk("hi")();
  };
  const health = W.makeHealth({}, undefined);
  const r = await W.callGeminiJson(chain, {}, FAKE_KEY, health);
  assert.equal(r.model, "model-b");
  assert.ok(W.memCooldowns.has("model-a"));

  W.__reset();
  globalThis.fetch = async () => httpError(403, `leaked ${FAKE_KEY}`)();
  const bad = await W.callGeminiJson(chain, {}, FAKE_KEY, W.makeHealth({}, undefined));
  assert.equal(bad.error.status, 503);
  assert.ok(!bad.error.message.includes(FAKE_KEY));
  assert.match(bad.error.message, /GEMINI_API_KEY/);
});

// --- bounded UTF-8 stream reader -------------------------------------------
test("bounded stream reader counts UTF-8 bytes, not JavaScript characters", async () => {
  const emoji = enc.encode("🙂");
  const split = new ReadableStream({ start(controller) { controller.enqueue(emoji.slice(0, 2)); controller.enqueue(emoji.slice(2)); controller.close(); } });
  assert.equal(await W.readStreamTextLimited(split, 4), "🙂");
  await assert.rejects(W.readStreamTextLimited(new Response("🙂").body, 3), { code: "PAYLOAD_TOO_LARGE" });
});

test("bounded stream reader cancels an oversized upstream response", async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(enc.encode("123456")); },
    cancel() { canceled = true; },
  });
  await assert.rejects(W.readStreamTextLimited(stream, 5), { code: "PAYLOAD_TOO_LARGE" });
  assert.equal(canceled, true);
});

test("Groq provider fallback sends compatible text chat and returns its stream", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    captured = { headers: init.headers, body: JSON.parse(init.body) };
    return new Response("data: [DONE]\\n\\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const result = await W.callGroqFallback({
    messages: [{ role: "system", content: "Be concise" }, { role: "user", content: "Hello" }],
    temperature: 0.4, max_tokens: 120,
  }, { GROQ_API_KEY: "gsk-test", GROQ_MODEL: "llama-3.3-70b-versatile" });
  assert.equal(result.model, "openai/gpt-oss-120b");
  assert.ok(result.res && result.res.body);
  assert.equal(captured.headers.Authorization, "Bearer gsk-test");
  assert.deepEqual(captured.body.messages, [
    { role: "system", content: "Be concise" }, { role: "user", content: "Hello" },
  ]);
  assert.equal(captured.body.stream, true);
  assert.equal(captured.body.temperature, 0.4);
  assert.equal(captured.body.max_tokens, 120);
});

test("Groq provider fallback skips image requests instead of dropping attachments", async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("must not call"); };
  const result = await W.callGroqFallback({
    messages: [{ role: "user", content: [{ type: "text", text: "Describe this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }],
  }, { GROQ_API_KEY: "gsk-test" });
  assert.match(result.message, /image or document attachment/);
  assert.equal(called, false);
});

test("Groq provider fallback reports upstream errors without leaking credentials", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400 });
  const result = await W.callGroqFallback({ messages: [{ role: "user", content: "Hi" }] }, { GROQ_API_KEY: "gsk-test" });
  assert.equal(result.status, 400);
  assert.match(result.message, /invalid request/);
});

test("Groq provider fallback gives up at the timeout it is handed", async () => {
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  });
  // AbortSignal.timeout timers are unref'd, so hold the event loop open until the abort fires.
  const keepAlive = setTimeout(() => {}, 5000);
  const started = Date.now();
  try {
    const result = await W.callGroqFallback({ messages: [{ role: "user", content: "Hi" }] }, { GROQ_API_KEY: "gsk-test" }, 40);
    assert.match(result.message, /timed out/);
    assert.ok(Date.now() - started < 2000);
  } finally {
    clearTimeout(keepAlive);
  }
});

function mockGoogleKeys(counter) {
  globalThis.fetch = async (url) => {
    counter.calls++;
    if (String(url).includes("openid-configuration")) {
      return new Response(JSON.stringify({ jwks_uri: "https://www.googleapis.com/oauth2/v3/certs" }), { status: 200 });
    }
    return new Response(JSON.stringify({ keys: [{ kid: "real", alg: "RS256", use: "sig", kty: "RSA", n: "AQAB", e: "AQAB" }] }),
      { status: 200, headers: { "Cache-Control": "public, max-age=3600" } });
  };
}
const fakeToken = (kid) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256", kid })}.${b64({ sub: "1" })}.AAAA`;
};

test("made-up key ids cannot force a Google key refresh on every request", async () => {
  W.__resetJwks();
  const counter = { calls: 0 };
  mockGoogleKeys(counter);
  for (let i = 0; i < 25; i++) assert.equal(await W.verifyGoogleIdToken(fakeToken("bogus-" + i), "client-id"), null);
  assert.equal(counter.calls, 2, "one discovery fetch and one key fetch, however many bad tokens arrive");
});

test("requests that arrive together share one Google key fetch", async () => {
  W.__resetJwks();
  const counter = { calls: 0 };
  mockGoogleKeys(counter);
  const results = await Promise.all(Array.from({ length: 10 }, () => W.verifyGoogleIdToken(fakeToken("bogus"), "client-id")));
  assert.deepEqual(results, Array(10).fill(null));
  assert.equal(counter.calls, 2);
});


// --- end-to-end: the real fetch handler, Gemini down, Groq backup ------------
const CLIENT_ID = "test-client-id";
async function e2eSetup({ gemini, groq }) {
  W.__resetJwks();
  W.__reset();
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", kid: "k1" });
  const body = b64({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "user-1", email: "user@example.com", email_verified: true, iat: now, exp: now + 600 });
  const sig = Buffer.from(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, pair.privateKey, new TextEncoder().encode(head + "." + body))).toString("base64url");
  const seen = { gemini: 0, groq: 0, groqAuth: null, models: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("openid-configuration")) return new Response(JSON.stringify({ jwks_uri: "https://www.googleapis.com/oauth2/v3/certs" }), { status: 200 });
    if (u.includes("googleapis.com/oauth2")) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "Cache-Control": "public, max-age=3600" } });
    if (u.includes("generativelanguage.googleapis.com")) { seen.gemini++; const match = /models\/([^:]+):/.exec(u); if (match) seen.models.push(match[1]); return gemini(init); }
    if (u.includes("api.groq.com")) { seen.groq++; seen.groqAuth = init.headers && init.headers.Authorization; return groq(init); }
    throw new Error("unexpected fetch: " + u);
  };
  const limiter = { limit: async () => ({ success: true }) };
  const env = (extra = {}) => ({ GOOGLE_CLIENT_ID: CLIENT_ID, GEMINI_API_KEY: FAKE_KEY, ULTRON_USER_LIMITER: limiter, ULTRON_IP_LIMITER: limiter, ...extra });
  const post = (envVars, messages = [{ role: "user", content: "Hi" }], model = "auto") => W.default.fetch(
    new Request("https://worker.test/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + head + "." + body + "." + sig },
      body: JSON.stringify({ model, messages }),
    }), envVars, { waitUntil() {} });
  return { env, post, seen };
}
const groqOk = () => new Response('data: {"choices":[{"delta":{"content":"from groq"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "Content-Type": "text/event-stream" } });
const allBusy = () => httpError(503, "The model is overloaded")();

test("e2e: Gemini 503 everywhere -> handler streams the Groq backup, not Gemini's error", async () => {
  const t = await e2eSetup({ gemini: allBusy, groq: groqOk });
  const res = await t.post(t.env({ GROQ_API_KEY: "gsk-test", DEFAULT_MODEL: "model-a", FALLBACK_MODELS: "model-b" }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-ULTRON-Fallback"), "provider");
  assert.equal(res.headers.get("X-ULTRON-Model"), "ultron");
  const streamText = await res.text();
  assert.match(streamText, /from groq/);
  assert.doesNotMatch(streamText, /gpt-oss-120b/);
  assert.ok(t.seen.gemini > 0, "Gemini was tried first");
  assert.equal(t.seen.groq, 1);
  assert.equal(t.seen.groqAuth, "Bearer gsk-test");
});

test("e2e: Gemini 503 and no GROQ_API_KEY -> clear 'backup not configured' message", async () => {
  const t = await e2eSetup({ gemini: allBusy, groq: () => { throw new Error("must not call"); } });
  const res = await t.post(t.env({ DEFAULT_MODEL: "model-a", FALLBACK_MODELS: "model-b" }));
  assert.equal(res.status, 503);
  assert.match(await res.text(), /Groq backup is not configured/);
  assert.equal(t.seen.groq, 0);
});

test("e2e: Gemini 503 and Groq 401 -> 502 naming the Groq failure, key not leaked", async () => {
  const t = await e2eSetup({ gemini: allBusy, groq: () => new Response(JSON.stringify({ error: { message: "Invalid API Key" } }), { status: 401 }) });
  const res = await t.post(t.env({ GROQ_API_KEY: "gsk-secret-123", DEFAULT_MODEL: "model-a", FALLBACK_MODELS: "model-b" }));
  const text = await res.text();
  assert.equal(res.status, 502);
  assert.match(text, /Groq backup failed/);
  assert.ok(!text.includes("gsk-secret-123"));
});

test("e2e: Gemini 503 and an image attachment -> Groq is skipped, reason reported", async () => {
  const t = await e2eSetup({ gemini: allBusy, groq: () => { throw new Error("must not call"); } });
  const res = await t.post(t.env({ GROQ_API_KEY: "gsk-test", DEFAULT_MODEL: "model-a", FALLBACK_MODELS: "model-b" }),
    [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }]);
  assert.equal(res.status, 502);
  assert.match(await res.text(), /image or document attachment/);
  assert.equal(t.seen.groq, 0);
});


test("browse reader requires exact trusted HTTPS hostnames and blocks unsafe URL forms", () => {
  const env = { BROWSE_ALLOWED_HOSTS: "docs.example.com, developer.mozilla.org" };
  const allowed = url => W.isAllowedBrowseUrl(new URL(url), env);
  assert.equal(allowed("https://docs.example.com/guide"), true);
  assert.equal(allowed("https://developer.mozilla.org/en-US/"), true);
  assert.equal(allowed("http://docs.example.com/"), false);
  assert.equal(allowed("https://unlisted.example.com/"), false);
  assert.equal(allowed("https://evil-docs.example.com/"), false);
  assert.equal(allowed("https://docs.example.com:8443/"), false);
  assert.equal(allowed("https://user:pass@docs.example.com/"), false);
  assert.equal(allowed("https://127.0.0.1/"), false);
  assert.equal(allowed("https://2130706433/"), false);
  assert.equal(allowed("https://[::1]/"), false);
  assert.equal(allowed("https://metadata.google.internal/"), false);
  assert.equal(W.isAllowedBrowseUrl(new URL("https://docs.example.com/"), {}), false);
  assert.equal(W.isAllowedBrowseUrl(new URL("https://docs.example.com/"), { BROWSE_ALLOWED_HOSTS: "*.example.com" }), false);
});

test("browse reader rejects redirects outside the exact host allowlist before fetching them", async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("", { status: 302, headers: { Location: "https://unlisted.example.com/private" } });
  };
  try {
    await assert.rejects(
      W.readPublicPageForAgent("https://docs.example.com/start", { BROWSE_ALLOWED_HOSTS: "docs.example.com" }),
      /redirected to a blocked or unapproved address/
    );
    assert.equal(calls, 1, "the redirect target must be rejected before a second request");
  } finally {
    globalThis.fetch = real;
  }
});

test("public model list exposes only ULTRON tier aliases", async () => {
  const response = await W.default.fetch(new Request("https://worker.test/models"), {}, { waitUntil() {} });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.data.map(item => item.id), ["ultron-auto", "ultron-fast", "ultron-reasoning"]);
  assert.doesNotMatch(JSON.stringify(body), /gemini|groq|gpt-oss|@cf\//i);
});

test("chat endpoint rejects arbitrary provider model IDs and accepts configured public tiers", async () => {
  const t = await e2eSetup({ gemini: () => okStream([sse("tier routed", { finishReason: "STOP" })]), groq: () => { throw new Error("Groq must not run"); } });
  for (const model of ["model-a", "gemini-3.5-flash", "some-valid-provider-id", "", "__proto__"]) {
    const response = await t.post(t.env({ DEFAULT_MODEL: "model-a" }), undefined, model);
    assert.equal(response.status, 400, "model should be rejected: " + JSON.stringify(model));
    assert.match(await response.text(), /Invalid model tier/);
  }
  assert.equal(t.seen.gemini, 0, "invalid model requests must not reach a provider");

  const response = await t.post(t.env({ DEFAULT_MODEL: "model-a", FAST_MODEL: "model-b" }), undefined, "ultron-fast");
  assert.equal(response.status, 200);
  assert.deepEqual(t.seen.models, ["model-b"], "ULTRON fast alias maps to server-side configuration");
});

test("public stream replaces provider model metadata", async () => {
  const payload = `data: {"model":"openai/gpt-oss-120b","choices":[{"delta":{"content":"ok"}}]}

`;
  const input = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(payload)); controller.close(); } });
  const reader = W.toPublicOpenAIStream(input).getReader();
  let text = "";
  for (;;) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
  assert.match(text, /"model":"ultron"/);
  assert.doesNotMatch(text, /gpt-oss-120b/);
});

// --- FLUX image generation --------------------------------------------------
test("image edit intent: attached images plus edit instructions route to Klein", () => {
  const image = { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } };
  assert.equal(W.detectImageEditRequest([{ role: "user", content: [{ type: "text", text: "Make this photo cinematic" }, image] }]).images.length, 1);
  assert.equal(W.detectImageEditRequest([{ role: "user", content: [{ type: "text", text: "What is in this picture?" }, image] }]), null);
  assert.equal(W.detectImageEditRequest([{ role: "user", content: "Make this photo cinematic" }]), null);
});

test("e2e: image edit uses FLUX.2 Klein multipart and returns an edited image", async () => {
  const t = await e2eSetup({ gemini: () => { throw new Error("Gemini must not run for image editing"); }, groq: () => { throw new Error("Groq must not run for image editing"); } });
  let called = null;
  const ai = { run: async (model, options) => { called = { model, options }; return { image: "AQIDBA==" }; } };
  const messages = [{ role: "user", content: [{ type: "text", text: "Make this photo cinematic" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } }] }];
  const res = await t.post(t.env({ AI: ai }), messages);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-ULTRON-Image-Model"), "ultron-image");
  assert.equal(res.headers.get("X-ULTRON-Image-Action"), "edit");
  assert.equal(called.model, "@cf/black-forest-labs/flux-2-klein-4b");
  assert.ok(called.options.multipart.body);
  assert.match(called.options.multipart.contentType, /multipart\/form-data; boundary=/);
  assert.equal(t.seen.gemini, 0);
  assert.equal(t.seen.groq, 0);
});

test("image intent: explicit create/draw requests are detected, explanations and code are not", () => {
  assert.deepEqual(W.detectImageGenerationRequest([{ role: "user", content: "Create an image of a horse in a misty forest" }]), { prompt: "Create an image of a horse in a misty forest" });
  assert.deepEqual(W.detectImageGenerationRequest([{ role: "user", content: "Draw a cinematic Kerala monsoon wallpaper" }]), { prompt: "Draw a cinematic Kerala monsoon wallpaper" });
  assert.deepEqual(W.detectImageGenerationRequest([{ role: "user", content: "Generate a logo for my video editing brand" }]), { prompt: "Generate a logo for my video editing brand" });
  const detailed = "Create an ultra-realistic cinematic image of a Kerala monsoon forest. " + "Detailed lighting, composition, atmosphere and realistic textures. ".repeat(45);
  const longResult = W.detectImageGenerationRequest([{ role: "user", content: detailed }]);
  assert.ok(longResult, "long image prompts must still route to FLUX");
  assert.equal(longResult.prompt.length, 2048, "only the prompt sent to FLUX is capped at 2048 characters");
  assert.ok(longResult.prompt.startsWith("Create an ultra-realistic cinematic image"));
  assert.equal(W.detectImageGenerationRequest([{ role: "user", content: "What is image generation and how does FLUX work?" }]), null);
  assert.equal(W.detectImageGenerationRequest([{ role: "user", content: "Create a website about horses" }]), null);
  assert.equal(W.detectImageGenerationRequest([{ role: "user", content: "Describe this image" }]), null);
});

test("e2e: explicit image request returns binary JPEG from the Workers AI binding", async () => {
  const t = await e2eSetup({ gemini: () => { throw new Error("Gemini must not be called for image generation"); }, groq: () => { throw new Error("Groq must not be called for image generation"); } });
  let called = null;
  const ai = { run: async (model, options) => { called = { model, options }; return { image: "AQIDBA==" }; } };
  const res = await t.post(t.env({ AI: ai }), [{ role: "user", content: "Create an image of a horse in a misty forest" }]);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "image/jpeg");
  assert.equal(res.headers.get("X-ULTRON-Image-Model"), "ultron-image");
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4]);
  assert.equal(called.model, "@cf/black-forest-labs/flux-1-schnell");
  assert.equal(called.options.steps, 4);
  assert.equal(called.options.prompt, "Create an image of a horse in a misty forest");
  assert.equal(t.seen.gemini, 0);
  assert.equal(t.seen.groq, 0);
});


test("e2e: ordinary text chat stays on Gemini even when Workers AI is available", async () => {
  const t = await e2eSetup({ gemini: () => okStream([sse("normal chat response", { finishReason: "STOP" })]), groq: () => { throw new Error("Groq must not be called"); } });
  let aiCalls = 0;
  const res = await t.post(t.env({ AI: { run: async () => { aiCalls++; return { image: "AQID" }; } }, DEFAULT_MODEL: "model-a" }), [{ role: "user", content: "Explain what a diffusion model is" }]);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /text\/event-stream/);
  assert.match(await res.text(), /normal chat response/);
  assert.equal(aiCalls, 0);
  assert.equal(t.seen.gemini, 1);
});

test("user memory is scoped by immutable Google subject", () => {
  assert.notEqual(W.userStoreKey("google-user-a", "memory"), W.userStoreKey("google-user-b", "memory"));
  assert.match(W.userStoreKey("google-user-a", "memory"), /user:v1:google-user-a:memory$/);
  assert.throws(() => W.userStoreKey("../bad", "memory"));
});
test("memory validator accepts bounded facts and rejects malformed or excessive data", () => {
  const good = W.validateUserMemory({ facts: [{ text: "I prefer concise answers." }] });
  assert.equal(good.ok, true);
  assert.equal(good.value.facts.length, 1);
  assert.equal(W.validateUserMemory({ facts: Array.from({ length: 101 }, () => ({ text: "fact" })) }).ok, false);
  assert.equal(W.validateUserMemory({ facts: [{ text: "x".repeat(501) }] }).ok, false);
  const duplicates = W.validateUserMemory({ facts: [
    { id: "old", text: "I prefer warm colors.", updatedAt: 10 },
    { id: "new", text: "i prefer warm colors", updatedAt: 20 },
    { id: "opposite", text: "I dislike warm colors", updatedAt: 25 },
    { id: "different", text: "I prefer cool colors.", updatedAt: 30 },
  ] });
  assert.equal(duplicates.value.facts.length, 2, "normalized duplicate facts collapse");
  assert.equal(duplicates.value.facts.find(fact => fact.text.toLowerCase().includes("warm")).id, "opposite", "newest opposite preference replaces the older conflicting fact");
  assert.equal(W.validateUserMemory({ facts: [{ text: "I prefer to save my health diagnosis" }] }).ok, false, "sensitive details are rejected server-side");
});
test("conversation archive validator strips non-text attachment payloads and enforces limits", () => {
  const good = W.validateConversationArchive({ threads: [{ id: "t1", title: "Chat", messages: [{ role: "user", content: [{ text: "hello" }, { image_url: { url: "data:image/png;base64,SECRET" } }] }] }] });
  assert.equal(good.ok, true);
  assert.equal(good.value.threads[0].messages[0].content, "hello");
  assert.equal(W.validateConversationArchive({ threads: Array.from({ length: 41 }, () => ({ id: "x", messages: [] })) }).ok, false);
});

test("total Gemini attempts are capped across a long model chain", async () => {
  const models = Array.from({ length: 20 }, (_, index) => "model-" + index);
  const failures = Object.fromEntries(models.map(model => [model, httpError(503, "busy")]));
  install(failures);
  const result = await W.callGemini(models, "{}", FAKE_KEY, W.makeHealth({}, undefined));
  assert.ok(result.error);
  assert.equal(calls.length, 9, "the request must stop after the global attempt budget");
  assert.equal(new Set(calls).size, 3, "the cap still allows fallback across the first three models");
});

test("Google Search grounding metadata is emitted as clickable source citations", async () => {
  const payload = {
    candidates: [{
      content: { parts: [{ text: "A grounded answer." }] },
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: "https://example.com/report", title: "Example Report" } },
          { web: { uri: "http://insecure.example/path", title: "Ignored HTTP source" } }
        ]
      }
    }]
  };
  const upstream = new Response("data: " + JSON.stringify(payload) + "\n\n");
  const stream = W.toOpenAIStream(upstream.body, "gemini-test");
  const output = await new Response(stream).text();
  assert.match(output, /A grounded answer\./);
  assert.match(output, /\[Example Report\]\(https:\/\/example\.com\/report\)/);
  assert.doesNotMatch(output, /Ignored HTTP source/);
});

test("CORS preflight allows PUT for cloud sync and exposes ULTRON headers", async () => {
  const req = new Request("https://openclaude-api.sharonmathew023.workers.dev/memory", {
    method: "OPTIONS",
    headers: {
      Origin: "https://sharonmathew023-blip.github.io",
      "Access-Control-Request-Method": "PUT",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  const res = await W.default.fetch(req, {}, {});
  assert.equal(res.status, 204);
  const methods = (res.headers.get("Access-Control-Allow-Methods") || "").split(",").map((s) => s.trim());
  assert.ok(methods.includes("PUT"), `expected PUT in Access-Control-Allow-Methods, got ${methods.join(", ")}`);
  const exposed = (res.headers.get("Access-Control-Expose-Headers") || "").split(",").map((s) => s.trim());
  for (const header of ["Retry-After", "X-ULTRON-Model", "X-ULTRON-Fallback", "X-ULTRON-Route", "X-ULTRON-Image-Model", "X-ULTRON-Image-Action", "X-ULTRON-Image-Prompt"]) {
    assert.ok(exposed.includes(header), `expected ${header} in Access-Control-Expose-Headers`);
  }
});

test("busyError preserves 429 status and Retry-After when all models exhaust", async () => {
  install({
    "model-a": httpError(429, "quota", { headers: { "Retry-After": "42" } }),
    "model-b": httpError(429, "quota", { headers: { "Retry-After": "42" } }),
    "model-c": httpError(429, "quota", { headers: { "Retry-After": "42" } }),
  });
  const result = await run();
  assert.ok(result.error);
  assert.equal(result.error.status, 429);
  assert.equal(result.error.retryAfter, "42");
});

async function authSetup({ sub = "user-1", email = "owner@example.com", onFetch } = {}) {
  W.__resetJwks();
  W.__reset();
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", kid: "k1" });
  const body = b64({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, email, email_verified: true, iat: now, exp: now + 600 });
  const sig = Buffer.from(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, pair.privateKey, new TextEncoder().encode(head + "." + body))).toString("base64url");
  const token = `${head}.${body}.${sig}`;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("openid-configuration")) return new Response(JSON.stringify({ jwks_uri: "https://www.googleapis.com/oauth2/v3/certs" }), { status: 200 });
    if (u.includes("googleapis.com/oauth2")) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "Cache-Control": "public, max-age=3600" } });
    if (onFetch) return onFetch(u, init);
    throw new Error("unexpected fetch: " + u);
  };
  return { token };
}

test("Composio redirect validator allows only trusted HTTPS connect.composio.dev URLs", () => {
  assert.equal(W.normalizeComposioRedirectUrl("https://connect.composio.dev/link/ln_abc"), "https://connect.composio.dev/link/ln_abc");
  for (const unsafe of [
    "",
    "http://connect.composio.dev/link/ln_abc",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "https://user:pass@connect.composio.dev/link/ln_abc",
    "https://connect.composio.dev:8443/link/ln_abc",
    "https://evil.example/link/ln_abc",
    "https://connect.composio.dev.evil.example/link/ln_abc",
    "https://github.com/login/oauth/authorize",
  ]) {
    assert.equal(W.normalizeComposioRedirectUrl(unsafe), null, "should reject unsafe redirect: " + unsafe);
  }
});

test("e2e: /composio/connect enforces redirect allowlist and blocks untrusted URLs", async () => {
  let mockRedirectUrl = "https://connect.composio.dev/link/ln_valid";
  let mockAccountStatus = "inactive";
  const connectionActions = [];
  const { token } = await authSetup({
    email: "owner@example.com",
    onFetch: async (url, init) => {
      if (url === "https://connect.composio.dev/mcp") {
        const rpc = JSON.parse(init.body);
        if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200, headers: { "Content-Type": "application/json", "MCP-Session-Id": "mcp-1" } });
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array", items: { type: "object", properties: { name: { type: "string" }, action: { type: "string", enum: ["list", "add"] } }, required: ["name", "action"], additionalProperties: false } } }, required: ["toolkits"], additionalProperties: false } }] } }));
        if (rpc.method === "tools/call" && rpc.params.name === "COMPOSIO_MANAGE_CONNECTIONS") {
          const action = rpc.params.arguments.toolkits[0].action;
          connectionActions.push(action);
          const structuredContent = action === "list" ? { status: "success", accounts: [{ status: mockAccountStatus, connected_account_id: "pending-account" }] } : { status: "initiated", connected_account_id: "pending-account", redirect_url: mockRedirectUrl };
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent } }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
      }
      throw new Error("unexpected fetch: " + url);
    },
  });
  const env = { GOOGLE_CLIENT_ID: CLIENT_ID, ULTRON_OWNER_EMAIL: "owner@example.com", COMPOSIO_API_KEY: "ck_test_1234567890" };
  const connectReq = () => new Request("https://worker.test/composio/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ toolkit: "github" }),
  });

  const okRes = await W.default.fetch(connectReq(), env, { waitUntil() {} });
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.redirectUrl, "https://connect.composio.dev/link/ln_valid");
  assert.equal(okData.connected, false, "an initiated account ID must not skip OAuth");
  assert.equal(okData.data, undefined, "never return raw connector responses");
  assert.deepEqual(connectionActions, ["list", "add"]);
  const statusRequest = () => W.default.fetch(new Request("https://worker.test/composio/status", { headers: { Authorization: "Bearer " + token } }), env, { waitUntil() {} });
  assert.equal((await (await statusRequest()).json()).connected, false, "inactive is not active");
  mockAccountStatus = "ACTIVE";
  assert.equal((await (await statusRequest()).json()).connected, true);
  assert.equal((await (await W.default.fetch(connectReq(), env, { waitUntil() {} })).json()).connected, true);
  assert.deepEqual(connectionActions.slice(-3), ["list", "list", "list"], "status and already connected never start OAuth");
  mockAccountStatus = "inactive";

  for (const bad of ["https://evil.example/phish", "http://connect.composio.dev/link/x", "https://user:pass@connect.composio.dev/link/x", "javascript:alert(1)"]) {
    mockRedirectUrl = bad;
    const badRes = await W.default.fetch(connectReq(), env, { waitUntil() {} });
    assert.equal(badRes.status, 502, "expected 502 for unsafe redirect " + bad);
    const badData = await badRes.json();
    assert.match(badData.error.message, /untrusted authorization URL/i);
  }
});

test("sensitive routes use separate rate-limit namespaces without consuming chat quota", async () => {
  const counts = new Map();
  const makeLimiter = (cap) => ({
    limit: async ({ key }) => {
      const next = (counts.get(key) || 0) + 1;
      counts.set(key, next);
      return { success: next <= cap };
    },
  });
  const kvStore = new Map();
  const kv = {
    get: async (k) => kvStore.get(k) || null,
    put: async (k, v) => kvStore.set(k, JSON.parse(v)),
  };
  const { token } = await authSetup({
    sub: "user-rl-1",
    email: "owner@example.com",
    onFetch: async () => new Response("<html><title>Docs</title><body>hi</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  });
  const env = {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GEMINI_API_KEY: FAKE_KEY,
    ULTRON_OWNER_EMAIL: "owner@example.com",
    COMPOSIO_API_KEY: "ck_test_1234567890",
    BROWSE_ALLOWED_HOSTS: "docs.example.com",
    ULTRON_STATE: kv,
    ULTRON_USER_LIMITER: makeLimiter(1),
    ULTRON_IP_LIMITER: makeLimiter(10),
    DEFAULT_MODEL: "model-a",
  };
  const authHeaders = { Authorization: "Bearer " + token, "CF-Connecting-IP": "203.0.113.9" };

  // Missing limiters in unit tests do not crash /memory, while /chat/completions still requires them.
  const noLimiterRes = await W.default.fetch(new Request("https://worker.test/memory", { method: "GET", headers: authHeaders }), { ...env, ULTRON_USER_LIMITER: undefined, ULTRON_IP_LIMITER: undefined }, { waitUntil() {} });
  assert.equal(noLimiterRes.status, 200);

  // Sync endpoints enforce their own namespaces cleanly (1st succeeds, 2nd hits 429).
  assert.equal((await W.default.fetch(new Request("https://worker.test/memory", { method: "PUT", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ facts: [{ text: "I prefer dark themes" }] }) }), env, { waitUntil() {} })).status, 200);
  const memLimited = await W.default.fetch(new Request("https://worker.test/memory", { method: "PUT", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ facts: [{ text: "I prefer light themes" }] }) }), env, { waitUntil() {} });
  assert.equal(memLimited.status, 429);
  assert.equal(memLimited.headers.get("Retry-After"), "60");

  assert.equal((await W.default.fetch(new Request("https://worker.test/conversations", { method: "GET", headers: authHeaders }), env, { waitUntil() {} })).status, 200);
  assert.equal((await W.default.fetch(new Request("https://worker.test/conversations", { method: "GET", headers: authHeaders }), env, { waitUntil() {} })).status, 429);

  assert.equal((await W.default.fetch(new Request("https://worker.test/account/access", { method: "GET", headers: authHeaders }), env, { waitUntil() {} })).status, 200);
  assert.equal((await W.default.fetch(new Request("https://worker.test/account/access", { method: "GET", headers: authHeaders }), env, { waitUntil() {} })).status, 429);

  assert.equal((await W.default.fetch(new Request("https://worker.test/browse", { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://docs.example.com/" }) }), env, { waitUntil() {} })).status, 200);
  assert.equal((await W.default.fetch(new Request("https://worker.test/browse", { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://docs.example.com/" }) }), env, { waitUntil() {} })).status, 429);

  assert.equal((await W.default.fetch(new Request("https://worker.test/composio/status", { method: "GET", headers: authHeaders }), env, { waitUntil() {} })).status, 502); // MCP fetch stub hits dummy response/error after passing limiter
  const compLimited = await W.default.fetch(new Request("https://worker.test/composio/status", { method: "GET", headers: authHeaders }), env, { waitUntil() {} });
  assert.equal(compLimited.status, 429);

  // Chat completion user quota key ("user-rl-1") was untouched by memory/conversations/browse/composio requests.
  assert.equal(counts.get("user-rl-1"), undefined);
});

// --- device tools: the browser runs the phone action, the Worker only routes it ---
const DEVICE_ID = "dev-11111111-2222-3333-4444-555555555555";
const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]).toString("base64");
const geminiParts = (parts) => () => new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
function deviceFrame(body) {
  const line = body.split("\n").find((l) => l.startsWith("data:") && !l.includes("[DONE]"));
  assert.ok(line, "expected a data frame");
  return JSON.parse(line.slice(5));
}

const DEVICE_SECRET = "test-device-signing-secret-0123456789";
const DEVICE_SUB = "user-device-1";

// Builds a pending block that the Worker itself would sign for DEVICE_SUB.
async function signedPending({ id = DEVICE_ID, name = "device_tap", args = { x: 1, y: 2 }, round = 1, expiresAt = Date.now() + 60_000, signature } = {}) {
  const signatureValue = signature === undefined
    ? await W.signDeviceAction(DEVICE_SECRET, { id, name, args, round, expiresAt, sub: DEVICE_SUB })
    : signature;
  return { id, name, args, round, expiresAt, sub: DEVICE_SUB, signature: signatureValue };
}

function makeReplayGuard() {
  const map = new Map();
  return {
    map,
    idFromName(name) { return name; },
    get(name) { return { fetch: async (_url, init) => {
      const { id } = JSON.parse(init.body);
      const key = name + ":" + id;
      if (map.has(key)) return Response.json({ fresh: false });
      map.set(key, true);
      return Response.json({ fresh: true });
    } }; },
  };
}

async function deviceSetup({ handler, sub = DEVICE_SUB, email = "owner@example.com", limiter = { limit: async () => ({ success: true }) }, replayGuard = makeReplayGuard() } = {}) {
  const seen = { bodies: [] };
  const { token } = await authSetup({ sub, email, onFetch: async (url, init) => {
    if (!String(url).includes("generativelanguage.googleapis.com")) throw new Error("unexpected fetch: " + url);
    seen.bodies.push(JSON.parse(init.body));
    return handler(init);
  }});
  const env = (extra = {}) => ({ GOOGLE_CLIENT_ID: CLIENT_ID, GEMINI_API_KEY: FAKE_KEY, ULTRON_OWNER_EMAIL: "owner@example.com", DEFAULT_MODEL: "model-a", ULTRON_DEVICE_SIGNING_SECRET: DEVICE_SECRET, ULTRON_DEVICE_AGENT_VERIFY_SECRET: "test-only-verification-secret-0123456789", ...(replayGuard ? { DEVICE_REPLAY_GUARD: replayGuard } : {}), ULTRON_USER_LIMITER: limiter, ULTRON_IP_LIMITER: limiter, ...extra });
  const post = (body, envVars = env()) => W.default.fetch(new Request("https://worker.test/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ model: "auto", ...body }),
  }), envVars, { waitUntil() {} });
  return { post, env, seen, token };
}

const userMessages = [{ role: "user", content: "tap the middle of the screen" }];

test("device: a valid function call returns one ultron_device_request frame", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ functionCall: { name: "device_tap", args: { x: 540, y: 1200 } } }]) });
  const res = await t.post({ deviceTools: true, messages: userMessages });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /text\/event-stream/);
  const frame = deviceFrame(await res.text());
  const request = frame.ultron_device_request;
  assert.match(request.id, /^dev-[0-9a-f-]{36}$/);
  assert.equal(request.name, "device_tap");
  assert.deepEqual(request.args, { x: 540, y: 1200 });
  assert.equal(request.round, 1);
  assert.equal(request.otherCalls, 0);
  assert.equal(frame.choices[0].delta.content, undefined, "a device frame carries no text");
  assert.equal(t.seen.bodies.length, 1, "one Gemini call per request");
  assert.deepEqual(t.seen.bodies[0].tools[0].functionDeclarations.map((d) => d.name),
    ["device_open_app", "device_screenshot", "device_tap", "device_swipe"]);
});

test("device: an unknown function name is refused and never becomes a frame", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ functionCall: { name: "device_shell", args: { cmd: "id" } } }]) });
  const res = await t.post({ deviceTools: true, messages: userMessages });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /Unknown device action/i);
});

test("device: malformed arguments are refused", async () => {
  const cases = [
    { name: "device_tap", args: { x: "540", y: 1200 } },
    { name: "device_tap", args: { x: 540 } },
    { name: "device_tap", args: { x: 540, y: 1200, extra: 1 } },
    { name: "device_tap", args: { x: 540, y: -4 } },
    { name: "device_open_app", args: { packageName: "com.foo; id" } },
    { name: "device_open_app", args: { packageName: "nodots" } },
    { name: "device_swipe", args: { x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 5000 } },
    { name: "device_screenshot", args: { zoom: 2 } },
  ];
  for (const call of cases) {
    const t = await deviceSetup({ handler: geminiParts([{ functionCall: call }]) });
    const res = await t.post({ deviceTools: true, messages: userMessages });
    assert.equal(res.status, 400, JSON.stringify(call));
  }
});

test("device: a matching result rebuilds the function call and response for Gemini", async () => {
  let call = 0;
  const t = await deviceSetup({ handler: () => {
    call += 1;
    return geminiParts(call === 1
      ? [{ functionCall: { name: "device_tap", args: { x: 540, y: 1200 } } }]
      : [{ text: "Tapped the middle of the screen." }])();
  }});
  const first = await t.post({ deviceTools: true, messages: userMessages });
  const request = deviceFrame(await first.text()).ultron_device_request;

  const second = await t.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: { id: request.id, name: request.name, args: request.args, round: request.round, expiresAt: request.expiresAt, signature: request.signature },
    deviceResult: { id: request.id, name: request.name, ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(second.status, 200);
  assert.match(await second.text(), /Tapped the middle of the screen/);
  const sent = t.seen.bodies[1].contents;
  const callTurn = sent.find((turn) => turn.role === "model" && turn.parts.some((p) => p.functionCall));
  assert.equal(callTurn.parts[0].functionCall.name, "device_tap");
  assert.deepEqual(callTurn.parts[0].functionCall.args, { x: 540, y: 1200 });
  const resultTurn = sent.find((turn) => turn.role === "user" && turn.parts.some((p) => p.functionResponse));
  assert.equal(resultTurn.parts[0].functionResponse.name, "device_tap");
  assert.match(resultTurn.parts[0].functionResponse.response.result, /"ok":true/);
});

test("device: a result with the wrong action id is refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: await signedPending(),
    deviceResult: { id: "dev-99999999-2222-3333-4444-555555555555", name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /pending action id/i);
  assert.equal(t.seen.bodies.length, 0, "Gemini is not called for a mismatched result");
});

test("device: a result with the wrong function name is refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: await signedPending(),
    deviceResult: { id: DEVICE_ID, name: "device_swipe", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /pending action name/i);
  assert.equal(t.seen.bodies.length, 0);
});

test("device: only one of several requested actions is sent to the browser", async () => {
  const t = await deviceSetup({ handler: geminiParts([
    { functionCall: { name: "device_tap", args: { x: 10, y: 20 } } },
    { functionCall: { name: "device_swipe", args: { x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 300 } } },
  ]) });
  const res = await t.post({ deviceTools: true, messages: userMessages });
  assert.equal(res.status, 200);
  const request = deviceFrame(await res.text()).ultron_device_request;
  assert.equal(request.name, "device_tap");
  assert.deepEqual(request.args, { x: 10, y: 20 });
  assert.equal(request.otherCalls, 1);
});

test("device: a screenshot result becomes an inline image, and an oversized one is refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "seen" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: await signedPending({ name: "device_screenshot", args: {} }),
    deviceResult: { id: DEVICE_ID, name: "device_screenshot", ok: true, pngBase64: PNG_B64 },
    messages: userMessages,
  });
  assert.equal(res.status, 200);
  const parts = t.seen.bodies[0].contents.flatMap((turn) => turn.parts);
  const image = parts.find((p) => p.inlineData);
  assert.ok(image, "the screenshot is attached for Gemini");
  assert.equal(image.inlineData.mimeType, "image/png");
  assert.equal(image.inlineData.data, PNG_B64);

  const big = await deviceSetup({ handler: geminiParts([{ text: "seen" }]) });
  const tooBig = await big.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: await signedPending({ name: "device_screenshot", args: {} }),
    deviceResult: { id: DEVICE_ID, name: "device_screenshot", ok: true, pngBase64: "A".repeat(2_000_004) },
    messages: userMessages,
  });
  assert.equal(tooBig.status, 413);
});

test("device: the device round limit and round/state mismatch are refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const tooManyRounds = await t.post({ deviceTools: true, deviceRound: 9, messages: userMessages });
  assert.equal(tooManyRounds.status, 400);
  const missingResult = await t.post({ deviceTools: true, deviceRound: 2, messages: userMessages });
  assert.equal(missingResult.status, 400);
  const stateOnRoundOne = await t.post({
    deviceTools: true,
    devicePending: await signedPending(),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(stateOnRoundOne.status, 400);
  assert.equal(t.seen.bodies.length, 0);
});

test("device: both tool modes in one request are refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({ deviceTools: true, enableTools: true, messages: userMessages });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /not both/i);
  assert.equal(t.seen.bodies.length, 0);
});

test("device: non-owner access is refused before Gemini runs", async () => {
  const t = await deviceSetup({ email: "stranger@example.com", handler: geminiParts([{ functionCall: { name: "device_tap", args: { x: 1, y: 2 } } }]) });
  const res = await t.post({ deviceTools: true, messages: userMessages });
  assert.equal(res.status, 403);
  assert.equal(t.seen.bodies.length, 0);
});

test("device: chat rate limiting still runs first", async () => {
  const t = await deviceSetup({ limiter: { limit: async () => ({ success: false }) }, handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({ deviceTools: true, messages: userMessages });
  assert.equal(res.status, 429);
  assert.equal(t.seen.bodies.length, 0);
});

test("device: the Composio path is unchanged by device mode", async () => {
  // Connected-app tools still require the owner account.
  const stranger = await deviceSetup({ email: "stranger@example.com", handler: geminiParts([{ text: "ok" }]) });
  const denied = await stranger.post({ enableTools: true, messages: userMessages });
  assert.equal(denied.status, 403);

  // With the owner account the Composio path still runs with its own declarations.
  // No device action is offered, and no device frame is produced.
  const owner = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const connected = await owner.post({ enableTools: true, messages: userMessages });
  assert.equal(connected.status, 200);
  assert.doesNotMatch(await connected.text(), /ultron_device_request/);
  const names = owner.seen.bodies[0].tools[0].functionDeclarations.map((d) => d.name);
  assert.deepEqual(names, ["OPEN_PUBLIC_WEBPAGE"]);
  assert.equal(names.some((n) => n.startsWith("device_")), false, "device tools do not leak into connected app mode");
});

// --- device signing and the Step 1.5 hardening --------------------------------
test("device signing: same input gives the same signature, another secret gives another", async () => {
  const action = { id: DEVICE_ID, name: "device_tap", args: { x: 5, y: 6 }, round: 1, expiresAt: 1_800_000_000_000, sub: DEVICE_SUB };
  const first = await W.signDeviceAction(DEVICE_SECRET, action);
  const second = await W.signDeviceAction(DEVICE_SECRET, action);
  assert.equal(first, second);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  const other = await W.signDeviceAction(DEVICE_SECRET + "-other", action);
  assert.notEqual(first, other);
  await assert.rejects(() => W.signDeviceAction("short", action));
});

test("device signing: changed arguments are refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const pending = await signedPending();
  pending.args = { x: 9, y: 9 };
  const res = await t.post({ deviceTools: true, deviceRound: 2, devicePending: pending, deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 }, messages: userMessages });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /signature/i);
  assert.equal(t.seen.bodies.length, 0);
});

test("device signing: a changed function name is refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const pending = await signedPending();
  pending.name = "device_open_app";
  pending.args = { packageName: "com.google.android.youtube" };
  const res = await t.post({ deviceTools: true, deviceRound: 2, devicePending: pending, deviceResult: { id: DEVICE_ID, name: "device_open_app", ok: true, exitCode: 0 }, messages: userMessages });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /signature/i);
});

test("device signing: an expired or invalid signature is refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const expired = await signedPending({ expiresAt: Date.now() - 5_000 });
  const expiredRes = await t.post({ deviceTools: true, deviceRound: 2, devicePending: expired, deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 }, messages: userMessages });
  assert.equal(expiredRes.status, 400);
  assert.match((await expiredRes.json()).error.message, /expired/i);

  const forged = await signedPending({ signature: "A".repeat(43) });
  const forgedRes = await t.post({ deviceTools: true, deviceRound: 2, devicePending: forged, deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 }, messages: userMessages });
  assert.equal(forgedRes.status, 400);
  assert.match((await forgedRes.json()).error.message, /signature/i);
  assert.equal(t.seen.bodies.length, 0);
});

test("device signing: a missing signing secret fails closed", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({ deviceTools: true, messages: userMessages }, t.env({ ULTRON_DEVICE_SIGNING_SECRET: undefined }));
  assert.equal(res.status, 503);
  assert.match((await res.json()).error.message, /ULTRON_DEVICE_SIGNING_SECRET/);
  assert.equal(t.seen.bodies.length, 0);
});

test("device access and turns agree on required agent verification settings before Gemini runs", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const access = async env => {
    const response = await W.default.fetch(new Request("https://worker.test/account/access", {
      headers: { Authorization: "Bearer " + t.token },
    }), env, { waitUntil() {} });
    return response.json();
  };
  assert.deepEqual(await access(t.env()), { connectedAppsAvailable: true, deviceConfigured: true });
  for (const secret of [undefined, "short", DEVICE_SECRET]) {
    const env = t.env({ ULTRON_DEVICE_AGENT_VERIFY_SECRET: secret });
    assert.deepEqual(await access(env), { connectedAppsAvailable: true, deviceConfigured: false });
    const response = await t.post({ deviceTools: true, messages: userMessages }, env);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error.message, /ULTRON_DEVICE_AGENT_VERIFY_SECRET/);
  }
  assert.equal(t.seen.bodies.length, 0);
});

test("device replay: device mode fails closed without the Durable Object binding", async () => {
  const t = await deviceSetup({ replayGuard: null, handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({ deviceTools: true, messages: userMessages });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error.message, /DEVICE_REPLAY_GUARD/);
  assert.equal(t.seen.bodies.length, 0, "Gemini is not called without replay protection");
});

test("device replay: a Durable Object outage fails closed", async () => {
  const down = { idFromName: name => name, get: () => ({ fetch: async () => new Response("unavailable", { status: 503 }) }) };
  const t = await deviceSetup({ replayGuard: down, handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: await signedPending(),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error.message, /unavailable/i);
  assert.equal(t.seen.bodies.length, 0);
});

test("device replay: a used action id is refused", async () => {
  const replayGuard = makeReplayGuard();
  const t = await deviceSetup({ replayGuard, handler: geminiParts([{ text: "ok" }]) });
  const pending = await signedPending();
  const body = { deviceTools: true, deviceRound: 2, devicePending: pending, deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 }, messages: userMessages };
  const first = await t.post(body);
  assert.equal(first.status, 200);
  const second = await t.post(body);
  assert.equal(second.status, 409);
  assert.match((await second.json()).error.message, /already used/i);
});

test("device replay: two duplicate results at the same time give one success and one conflict", async () => {
  const replayGuard = makeReplayGuard();
  const t = await deviceSetup({ replayGuard, handler: geminiParts([{ text: "ok" }]) });
  const pending = await signedPending();
  const body = { deviceTools: true, deviceRound: 2, devicePending: pending, deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 }, messages: userMessages };
  const statuses = (await Promise.all([t.post(body), t.post(body)])).map((res) => res.status).sort();
  assert.deepEqual(statuses, [200, 409]);
});

test("device context: trail entries are marked browser-reported", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 3,
    deviceTrail: [{ name: "device_open_app", args: { packageName: "com.google.android.youtube" }, result: { ok: true, exitCode: 0 } }],
    devicePending: await signedPending({ round: 2 }),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 200);
  const turns = t.seen.bodies[0].contents.filter((turn) => turn.parts.some((p) => p.functionResponse));
  assert.equal(turns.length, 2);
  assert.equal(turns[0].parts[0].functionResponse.response.source, "browser-reported");
  assert.equal(turns[1].parts[0].functionResponse.response.source, "worker-signed");
});

test("device context: round and trail must agree", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const trail = [
    { name: "device_tap", args: { x: 1, y: 1 }, result: { ok: true, exitCode: 0 } },
    { name: "device_tap", args: { x: 2, y: 2 }, result: { ok: true, exitCode: 0 } },
  ];
  const mismatched = await t.post({
    deviceTools: true,
    deviceRound: 2,
    deviceTrail: trail,
    devicePending: await signedPending(),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(mismatched.status, 400);
  assert.match((await mismatched.json()).error.message, /round/i);

  const fullTrail = Array.from({ length: 6 }, (_, index) => ({ name: "device_tap", args: { x: index, y: index }, result: { ok: true, exitCode: 0 } }));
  const tooMany = await t.post({
    deviceTools: true,
    deviceRound: 8,
    deviceTrail: fullTrail,
    devicePending: await signedPending({ round: 7 }),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(tooMany.status, 400);
  assert.equal(t.seen.bodies.length, 0);
});

test("device context: the pending action must belong to the previous round", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 3,
    deviceTrail: [{ name: "device_tap", args: { x: 1, y: 1 }, result: { ok: true, exitCode: 0 } }],
    devicePending: await signedPending({ round: 1 }),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /round/i);
});

test("device screenshot: a non-PNG payload is refused", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const notPng = Buffer.from("not a png at all, just text").toString("base64");
  const res = await t.post({
    deviceTools: true,
    deviceRound: 2,
    devicePending: await signedPending({ name: "device_screenshot", args: {} }),
    deviceResult: { id: DEVICE_ID, name: "device_screenshot", ok: true, pngBase64: notPng },
    messages: userMessages,
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /PNG/i);
  assert.equal(t.seen.bodies.length, 0);
});

test("device screenshot: an earlier screenshot says the image is not attached", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  const res = await t.post({
    deviceTools: true,
    deviceRound: 3,
    deviceTrail: [{ name: "device_screenshot", args: {}, result: { ok: true, pngBase64: PNG_B64 } }],
    devicePending: await signedPending({ round: 2 }),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 200);
  const turns = t.seen.bodies[0].contents.filter((turn) => turn.parts.some((p) => p.functionResponse));
  assert.match(turns[0].parts[0].functionResponse.response.result, /not attached/i);
  assert.equal(turns[0].parts.some((p) => p.inlineData), false);
});

test("device mode cannot be diverted to image editing", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "device answer" }]) });
  const pngUrl = "data:image/png;base64," + PNG_B64;
  const res = await t.post({
    deviceTools: true,
    messages: [{ role: "user", content: [{ type: "text", text: "edit this screenshot and open youtube" }, { type: "image_url", image_url: { url: pngUrl } }] }],
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /device answer/);
  assert.equal(t.seen.bodies[0].tools[0].functionDeclarations.length, 4);
});

test("device: prototype property names are a clean 400, not a 502", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "ok" }]) });
  for (const name of ["__proto__", "toString", "constructor"]) {
    const pending = await signedPending({ name });
    const res = await t.post({
      deviceTools: true,
      deviceRound: 2,
      devicePending: pending,
      deviceResult: { id: DEVICE_ID, name, ok: true, exitCode: 0 },
      messages: userMessages,
    });
    assert.equal(res.status, 400, name);
    assert.match((await res.json()).error.message, /Unknown pending device action/i, name);
  }
  assert.equal(t.seen.bodies.length, 0);
});

test("device: round 4 synthesizes text without device tools and round-4 proofs are rejected", async () => {
  const t = await deviceSetup({ handler: geminiParts([{ text: "Completed all three phone actions." }]) });
  const trail = [
    { name: "device_tap", args: { x: 1, y: 1 }, result: { ok: true, exitCode: 0 } },
    { name: "device_tap", args: { x: 2, y: 2 }, result: { ok: true, exitCode: 0 } },
  ];
  const res = await t.post({
    deviceTools: true,
    deviceRound: 4,
    deviceTrail: trail,
    devicePending: await signedPending({ round: 3 }),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(res.status, 200);
  const bodyText = await res.text();
  assert.match(bodyText, /Completed all three phone actions/);
  assert.doesNotMatch(bodyText, /ultron_device_request/);
  assert.equal(t.seen.bodies[0].tools, undefined, "round 4 must not expose device tools to Gemini");

  // Even if Gemini somehow emitted a functionCall on round 4, it must not be signed.
  const rogue = await deviceSetup({ handler: geminiParts([{ functionCall: { name: "device_tap", args: { x: 5, y: 5 } } }]) });
  const rogueRes = await rogue.post({
    deviceTools: true,
    deviceRound: 4,
    deviceTrail: trail,
    devicePending: await signedPending({ round: 3 }),
    deviceResult: { id: DEVICE_ID, name: "device_tap", ok: true, exitCode: 0 },
    messages: userMessages,
  });
  assert.equal(rogueRes.status, 502);

  // verifyDeviceActionProof must reject round: 4.
  const round4Proof = { id: DEVICE_ID, name: "device_tap", args: { x: 3, y: 4 }, round: 4, expiresAt: Date.now() + 60_000, sub: DEVICE_SUB };
  round4Proof.signature = await W.signDeviceAction(DEVICE_SECRET, round4Proof);
  assert.equal(await W.verifyDeviceActionProof({ ULTRON_DEVICE_SIGNING_SECRET: DEVICE_SECRET }, round4Proof), false);
});

test("device-verify uses ULTRON_DEVICE_VERIFY_LIMITER independently of chat quota", async () => {
  const proof = { id: DEVICE_ID, name: "device_tap", args: { x: 3, y: 4 }, round: 2, expiresAt: Date.now() + 60_000, sub: DEVICE_SUB };
  proof.signature = await W.signDeviceAction(DEVICE_SECRET, proof);
  let verifyCalls = 0;
  let chatUserCalls = 0;
  const env = {
    ULTRON_DEVICE_SIGNING_SECRET: DEVICE_SECRET,
    ULTRON_DEVICE_AGENT_VERIFY_SECRET: "local-agent-verification-secret-0123456789",
    ULTRON_DEVICE_VERIFY_LIMITER: { limit: async () => ({ success: ++verifyCalls <= 2 }) },
    ULTRON_USER_LIMITER: { limit: async () => { chatUserCalls++; return { success: true }; } },
    ULTRON_IP_LIMITER: { limit: async () => ({ success: true }) },
  };
  const call = () => W.default.fetch(new Request("https://worker.test/device/verify", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.ULTRON_DEVICE_AGENT_VERIFY_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify(proof),
  }), env, { waitUntil() {} });
  assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 429);
  assert.equal(chatUserCalls, 0, "device-verify must not consume ULTRON_USER_LIMITER");
});

test("code-review skill with disconnected GitHub falls back to plain chat for owner while preserving owner check", async () => {
  const sseBody = new ReadableStream({
    start(ctl) {
      ctl.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ candidates: [{ content: { parts: [{ text: "Code looks clean." }] }, finishReason: "STOP" }] }) + "\n\n"));
      ctl.close();
    },
  });
  const owner = await deviceSetup({
    handler: () => new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
  });
  const ok = await owner.post({
    enableTools: true,
    composioSessionId: "",
    skills: [{ name: "Code Review", command: "code-review", tools: ["github.read"] }],
    messages: [{ role: "user", content: "review this code: function add(a,b){return a+b;}" }],
  });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Code looks clean/);

  const stranger = await deviceSetup({
    email: "stranger@example.com",
    handler: geminiParts([{ text: "should not run" }]),
  });
  const denied = await stranger.post({
    enableTools: true,
    composioSessionId: "",
    skills: [{ name: "Code Review", command: "code-review", tools: ["github.read"] }],
    messages: [{ role: "user", content: "review this code" }],
  });
  assert.equal(denied.status, 403);
  assert.equal(stranger.seen.bodies.length, 0);
});

test("DeviceReplayGuard uses bounded inline cleanup and alarm pruning without full-prefix scans", async () => {
  const records = new Map();
  for (let i = 0; i < 80; i++) {
    records.set(`device-action:v1:dev-00000000-0000-0000-0000-${String(i).padStart(12, "0")}`, { expiresAt: Date.now() - 1000 });
  }
  const listLimits = [];
  let alarmScheduledAt = null;
  const storage = {
    transaction(callback) {
      const tx = {
        list: async ({ prefix, limit }) => {
          listLimits.push(limit);
          return new Map([...records].filter(([k]) => k.startsWith(prefix)).slice(0, limit));
        },
        get: async (key) => records.get(key),
        put: async (key, value) => records.set(key, value),
        delete: async (key) => records.delete(key),
      };
      return callback(tx);
    },
    setAlarm: async (ts) => { alarmScheduledAt = ts; },
  };
  const guard = new W.DeviceReplayGuard({ storage });
  const freshId = "dev-99999999-2222-3333-4444-555555555555";
  const res = await guard.fetch(new Request("https://guard.test/claim", { method: "POST", body: JSON.stringify({ id: freshId }) }));
  assert.equal((await res.json()).fresh, true);
  assert.deepEqual(listLimits, [64], "inline cleanup is bounded to a single 64-entry batch");
  assert.ok(Number.isFinite(alarmScheduledAt) && alarmScheduledAt > Date.now());
  await guard.alarm();
  assert.equal(records.size, 1, "alarm finishes pruning remaining expired entries while keeping the fresh claim");
  assert.equal(records.has("device-action:v1:" + freshId), true);
});

test("callGeminiJson respects a shared deadline and cancellation", async () => {
  let fetchCalled = 0;
  await authSetup({
    onFetch: async () => {
      fetchCalled++;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200 });
    },
  });
  const exhausted = await W.callGeminiJson(["model-a"], { contents: [] }, FAKE_KEY, W.makeHealth({}, { waitUntil() {} }), {
    deadlineAt: Date.now() + 10, // less than MIN_ATTEMPT_MS (50ms in test harness)
  });
  assert.equal(exhausted.error.status, 503);

  const cancelled = new AbortController();
  cancelled.abort();
  const aborted = await W.callGeminiJson(["model-a"], { contents: [] }, FAKE_KEY, W.makeHealth({}, { waitUntil() {} }), {
    signal: cancelled.signal,
  });
  assert.equal(aborted.error.status, 499);
  assert.equal(fetchCalled, 0);
});

test("toComposioAgentStream emits SSE keepalive comments before final completion", async () => {
  const controller = new AbortController();
  const delayed = new Promise((resolve) => setTimeout(() => resolve({ text: "Agent finished", model: "model-a" }), 65));
  const stream = W.toComposioAgentStream({ promise: delayed, controller, keepaliveMs: 20 });
  const text = await new Response(stream).text();
  assert.match(text, /^: keepalive\n\n/);
  assert.match(text, /Agent finished/);
  assert.match(text, /data: \[DONE\]\n\n$/);
});

test("code-review skill with connected GitHub invokes Composio MCP and /device/verify rejects signed round-4 proofs", async () => {
  let mcpCalled = 0;
  const { token } = await authSetup({
    onFetch: async (url, init) => {
      if (url === "https://connect.composio.dev/mcp") {
        mcpCalled++;
        const rpc = JSON.parse(init.body);
        if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200, headers: { "MCP-Session-Id": "sess-mcp" } });
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        if (rpc.method === "tools/list") {
          return new Response(JSON.stringify({
            jsonrpc: "2.0", id: rpc.id,
            result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS", description: "Search", inputSchema: { type: "object", properties: {} } }] },
          }), { status: 200 });
        }
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Connected review complete." }] } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error("unexpected fetch " + url);
    },
  });
  const env = {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    ULTRON_OWNER_EMAIL: "owner@example.com",
    GEMINI_API_KEY: FAKE_KEY,
    COMPOSIO_API_KEY: "ck_test_1234567890",
    DEFAULT_MODEL: "model-a",
    ULTRON_DEVICE_SIGNING_SECRET: DEVICE_SECRET,
    ULTRON_DEVICE_AGENT_VERIFY_SECRET: "local-agent-verification-secret-0123456789",
    ULTRON_USER_LIMITER: { limit: async () => ({ success: true }) },
    ULTRON_IP_LIMITER: { limit: async () => ({ success: true }) },
    ULTRON_DEVICE_VERIFY_LIMITER: { limit: async () => ({ success: true }) },
  };
  const connected = await W.default.fetch(new Request("https://worker.test/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "auto",
      enableTools: true,
      composioSessionId: "sess-connected",
      skills: [{ name: "Code Review", command: "code-review", tools: ["github.read"] }],
      messages: [{ role: "user", content: "review my repo" }],
    }),
  }), env, { waitUntil() {} });
  assert.equal(connected.status, 200);
  assert.match(await connected.text(), /Connected review complete/);
  assert.ok(mcpCalled >= 3, "connected code-review skill must initialize Composio MCP");

  const round4Proof = { id: DEVICE_ID, name: "device_tap", args: { x: 1, y: 2 }, round: 4, expiresAt: Date.now() + 60_000, sub: DEVICE_SUB };
  round4Proof.signature = await W.signDeviceAction(DEVICE_SECRET, round4Proof);
  const verify4 = await W.default.fetch(new Request("https://worker.test/device/verify", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.ULTRON_DEVICE_AGENT_VERIFY_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify(round4Proof),
  }), env, { waitUntil() {} });
  assert.equal(verify4.status, 403);
});

test("callGemini and fallback paths respect cancellation", async () => {
  let fetchCount = 0;
  await authSetup({
    onFetch: async () => {
      fetchCount++;
      return okStream([sse("should not run", { finishReason: "STOP" })]);
    },
  });
  const ac = new AbortController();
  ac.abort();
  const res = await W.callGemini(["model-a"], "{}", FAKE_KEY, W.makeHealth({}, { waitUntil() {} }), { signal: ac.signal });
  assert.equal(res.error.status, 499);
  assert.equal(fetchCount, 0);
});

async function setupConnector(onRpc, onModel, email = "owner@example.com") {
  const env = {
    GOOGLE_CLIENT_ID: CLIENT_ID, ULTRON_OWNER_EMAIL: "owner@example.com", GEMINI_API_KEY: FAKE_KEY,
    COMPOSIO_API_KEY: "ck_sentinel_consumer_key", DEFAULT_MODEL: "model-a",
    ULTRON_USER_LIMITER: { limit: async () => ({ success: true }) },
    ULTRON_IP_LIMITER: { limit: async () => ({ success: true }) },
  };
  const { token } = await authSetup({ email, onFetch: async (url, init) => {
    if (url.includes("generativelanguage.googleapis.com")) {
      assert.doesNotMatch(init.body, /ck_sentinel_consumer_key/);
      return Response.json({ candidates: [{ content: { role: "model", parts: onModel(JSON.parse(init.body)) } }] });
    }
    assert.equal(url, "https://connect.composio.dev/mcp");
    assert.equal(init.headers["x-consumer-api-key"], env.COMPOSIO_API_KEY);
    assert.equal(init.redirect, "error");
    const rpc = JSON.parse(init.body);
    if (rpc.method === "initialize") {
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18" } },
        { headers: { "MCP-Session-Id": "transport-session" } });
    }
    assert.equal(init.headers["MCP-Protocol-Version"], "2025-06-18");
    assert.equal(init.headers["MCP-Session-Id"], "transport-session");
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = onRpc(rpc);
    return result instanceof Response ? result : Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  return (path, body) => W.default.fetch(new Request("https://worker.test" + path, {
    method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil() {} });
}

test("MCP status uses list only and an inactive account id cannot suppress GitHub authorization", async () => {
  const actions = [];
  let status = "INACTIVE";
  const send = await setupConnector(rpc => {
    if (rpc.method === "tools/list") return { tools: [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: {
      type: "object", properties: { toolkits: { type: "array", items: { $ref: "#/$defs/Connection" } } },
      $defs: { Connection: { type: "object", properties: { name: { type: "string" }, action: { enum: ["list", "add"] } } } },
    } }] };
    assert.equal(rpc.params.name, "COMPOSIO_MANAGE_CONNECTIONS");
    const [op] = rpc.params.arguments.toolkits;
    assert.equal(op.name, "github_mcp");
    actions.push(op.action);
    const entry = op.action === "add"
      ? { status: "initiated", connected_account_id: "pending", redirect_url: "https://connect.composio.dev/link/ln_test" }
      : { accounts: [{ status, connected_account_id: "private-id" }] };
    const data = { results: { github_mcp: entry }, summary: { active_connections: 0 }, message: "disconnected" };
    return { content: [{ type: "text", text: JSON.stringify({ successful: true, data }) }] };
  });
  assert.deepEqual(await (await send("/composio/status")).json(), { ok: true, connected: false });
  const pending = await (await send("/composio/connect", { toolkit: "github" })).json();
  assert.deepEqual(pending, { ok: true, connected: false, redirectUrl: "https://connect.composio.dev/link/ln_test" });
  status = "ACTIVE";
  assert.deepEqual(await (await send("/composio/connect", {})).json(), { ok: true, connected: true, redirectUrl: null });
  assert.equal((await send("/composio/status?toolkit=other")).status, 400);
  assert.deepEqual(actions, ["list", "list", "add", "list"]);
});

test("MCP handles paginated split SSE events, ignores unrelated ids and closes an open stream", { timeout: 3000 }, async () => {
  let cancelled = false;
  const send = await setupConnector(rpc => {
    if (!rpc.params.cursor) return { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }], nextCursor: "next" };
    assert.equal(rpc.params.cursor, "next");
    const tools = ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_MANAGE_CONNECTIONS"].map(name => ({ name }));
    const stream = new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(': ping\r\n\r\ndata: {"jsonrpc":"2.0","id":999,"result":{}}\n\n'
          + 'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":' + rpc.id + ',"result":' + JSON.stringify({ tools }) + '}\r\n\r\n'
          + 'data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n');
        for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
      },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  });
  const result = await send("/composio/session", {});
  assert.equal(result.status, 200);
  assert.equal((await result.json()).toolkits.length, 4);
  assert.equal(cancelled, true);
});

test("MCP refuses mismatched JSON-RPC replies and keeps upstream failure details private", async () => {
  let wrongId = true;
  const send = await setupConnector(() => wrongId
    ? Response.json({ jsonrpc: "2.0", id: 999, result: { structuredContent: { status: "active" } } })
    : new Response("private failure detail", { status: 401 }));
  assert.equal((await send("/composio/status")).status, 502);
  wrongId = false;
  const result = await send("/composio/status");
  assert.equal(result.status, 502);
  assert.doesNotMatch(await result.text(), /private failure detail/);
});

test("MCP reports JSON-RPC errors without forwarding private error details", async () => {
  const send = await setupConnector(rpc => Response.json({
    jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "private failure detail" },
  }));
  const result = await send("/composio/status");
  assert.equal(result.status, 502);
  const message = (await result.json()).error.message;
  assert.ok(message.includes("tools/list") && message.includes("-32602"));
  assert.doesNotMatch(message, /private failure detail/);
});

test("MCP search, schema lookup and GitHub read work with referenced schemas and grouped Gemini responses", async () => {
  const slug = "GITHUB_MCP_LIST_BRANCHES";
  const search = "COMPOSIO_SEARCH_TOOLS", schemas = "COMPOSIO_GET_TOOL_SCHEMAS", execute = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const object = properties => ({ type: "object", properties, additionalProperties: false, required: Object.keys(properties) });
  const list = items => ({ type: "array", items });
  const string = { type: "string" };
  const query = object({ use_case: string });
  const tools = [
    { name: search, inputSchema: { ...object({ queries: list({ $ref: "#/$defs/Query" }), session: object({ generate_id: { type: "boolean" } }) }), $defs: { Query: query } } },
    { name: schemas, inputSchema: object({ tool_slugs: list(string), session_id: string, include: list(string) }) },
    { name: execute, inputSchema: object({ tools: list(object({ tool_slug: string, arguments: { type: "object", additionalProperties: true } })), session_id: string, sync_response_to_workbench: { type: "boolean" } }) },
  ];
  let round = 0;
  const calls = [];
  const send = await setupConnector(rpc => {
    if (rpc.method === "tools/list") return { tools };
    calls.push(rpc.params);
    const name = rpc.params.name;
    if (name === search) return { structuredContent: { data: { session: { id: "search-session" }, tool_schemas: { [slug]: {}, GITHUB_MCP_CREATE_ISSUE: {} } } } };
    if (name === schemas) {
      const input_schema = object({ owner: { type: "string", "x-mcp-header": "owner" }, repo: string });
      return { structuredContent: { data: { tool_schemas: { [slug]: { input_schema } } } } };
    }
    return { structuredContent: { branches: ["main"] } };
  }, body => {
    round++;
    if (round === 1) return [
      { functionCall: { name: search, id: "search", args: { queries: [{ use_case: "list branches" }] } } },
      { functionCall: { name: schemas, id: "schema", args: { tool_slugs: [slug] } } },
    ];
    if (round === 2) {
      assert.deepEqual(body.contents.at(-1).parts.map(p => p.functionResponse.id), ["search", "schema"]);
      assert.doesNotMatch(JSON.stringify(body.contents), /GITHUB_MCP_CREATE_ISSUE/);
      return [{ functionCall: { name: execute, args: { tools: [{ tool_slug: slug, arguments: '{"owner":"example","repo":"demo"}' }] } } }];
    }
    return [{ text: "Found main" }];
  });
  const result = await send("/chat/completions", { enableTools: true, composioSessionId: "consumer-mcp", messages: userMessages });
  assert.match(await result.text(), /Found main/);
  assert.deepEqual(calls.map(call => call.name), [search, schemas, execute]);
  assert.equal(calls[1].arguments.session_id, "search-session");
  assert.deepEqual(calls[1].arguments.include, ["input_schema"]);
  assert.deepEqual(calls[2].arguments, { session_id: "search-session", sync_response_to_workbench: false, tools: [{ tool_slug: slug, arguments: { owner: "example", repo: "demo" } }] });
});

test("a web-only skill cannot use MCP even with a saved GitHub connection", async () => {
  let connections = 0;
  const send = await setupConnector(() => { connections++; return { tools: [] }; }, body => {
    assert.deepEqual(body.tools[0].functionDeclarations.map(d => d.name), ["OPEN_PUBLIC_WEBPAGE"]);
    return [{ text: "Web only" }];
  });
  const res = await send("/chat/completions", { enableTools: true, composioSessionId: "consumer-mcp", skills: [{ name: "Web research", tools: ["web.read"] }], messages: userMessages });
  assert.match(await res.text(), /Web only/);
  assert.equal(connections, 0);
});

test("device integration: browser, loopback agent and Worker complete a signed three-action turn", async () => {
  const { createDeviceAgent } = await import("./device-agent/agent.js");
  const { probeAdbDevice } = await import("./device-agent/adb.js");
  const { createWorkerVerifier } = await import("./device-agent/server.js");
  const { runInNewContext } = await import("node:vm");
  const prompts = [], commands = [], localCalls = [], rounds = [];
  const steps = [
    ["screenshot", {}],
    ["tap", { x: 540, y: 1024 }],
    ["swipe", { x1: 150, y1: 1200, x2: 150, y2: 700, durationMs: 250 }],
  ];
  let step = 0;
  const t = await deviceSetup({ handler: () => {
    if (step === steps.length) return geminiParts([{ text: "Finished" }])();
    const [action, args] = steps[step++];
    return geminiParts([{ functionCall: { name: "device_" + action, args, id: "call-" + step }, thoughtSignature: "bWV0YQ==" }])();
  } });
  const verificationKey = "test-verification-value-".repeat(2);
  const env = t.env({ ULTRON_DEVICE_AGENT_VERIFY_SECRET: verificationKey });
  const token = "agent-test-only-".repeat(3);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAABDgAAAlg", "base64");
  const exec = async argv => {
    commands.push(argv);
    if (argv[0] === "devices") return { exitCode: 0, stdout: Buffer.from("DemoPhone\tdevice\n") };
    return { exitCode: 0, stdout: argv.includes("exec-out") ? png : Buffer.alloc(0) };
  };
  const server = createDeviceAgent({
    token, exec, probeDevice: target => probeAdbDevice(exec, target),
    verifyAction: createWorkerVerifier(verificationKey, "https://worker.test", {
      fetchImpl: async (url, init) => W.default.fetch(new Request(url, init), env, { waitUntil() {} }),
    }),
    approveAction: async ({ name, serial }) => { prompts.push([name, serial]); return true; },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const browser = { URL, AbortController, crypto, setTimeout, clearTimeout, atob, fetch: (url, init) => {
      localCalls.push(init.body || "");
      return realFetch(url, init);
    } };
    runInNewContext(fs.readFileSync(path.join(here, "device-client.js"), "utf8"), browser);
    const client = browser.ULTRONDeviceClient;
    client.setAgentUrl("http://127.0.0.1:" + server.address().port);
    client.setToken(token);
    assert.equal((await client.health()).serial, "DemoPhone");
    const result = await client.runDeviceLoop({
      approve: async () => true,
      sendRound: async context => {
        rounds.push(context);
        const response = await t.post({ messages: userMessages, deviceTools: true, web_search: true, ...context }, env);
        const raw = await response.text();
        assert.equal(response.status, 200, raw);
        const frame = deviceFrame(raw);
        return frame.ultron_device_request ? { kind: "device", request: frame.ultron_device_request }
          : { kind: "text", text: frame.choices[0].delta.content };
      },
    });
    assert.equal(result.text, "Finished");
    assert.deepEqual(prompts, steps.map(([name]) => [name, "DemoPhone"]));
    assert.equal(commands.length, 9);
    for (const command of commands.filter(argv => argv[0] !== "devices")) assert.deepEqual(command.slice(0, 2), ["-s", "DemoPhone"]);
    assert.equal(localCalls.filter(Boolean).length, 6);
    assert.doesNotMatch(localCalls.join(""), /thoughtSignature|callId/);
    assert.equal(JSON.stringify(rounds).includes(token), false);
    assert.equal(rounds[1].deviceResult.screenWidth, 1080);
    assert.equal(rounds[1].deviceResult.screenHeight, 2400);
    assert.doesNotMatch(JSON.stringify(rounds.slice(2)), /pngBase64/);
    const final = t.seen.bodies.at(-1);
    assert.equal(final.tools, undefined);
    assert.doesNotMatch(JSON.stringify(final), /inlineData/);
    const parts = final.contents.flatMap(turn => turn.parts);
    assert.deepEqual(parts.filter(p => p.functionCall).map(p => p.thoughtSignature), steps.map(() => "bWV0YQ=="));
    assert.deepEqual(parts.filter(p => p.functionResponse).map(p => p.functionResponse.id), ["call-1", "call-2", "call-3"]);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test("public health identifies the UI release without exposing connector settings or credentials", async () => {
  const page = fs.readFileSync(path.join(here, "index.html"), "utf8");
  const release = page.match(/<meta name="ultron-release" content="([^"]+)"/)?.[1];
  assert.ok(release);
  const env = { GEMINI_API_KEY: "sentinel-key", COMPOSIO_API_KEY: "sentinel-connector", ULTRON_OWNER_EMAIL: "owner@example.test" };
  const response = await W.default.fetch(new Request("https://worker.test/health"), env, { waitUntil() {} });
  assert.equal(response.status, 200);
  const info = await response.json();
  assert.equal(info.ok, true);
  assert.equal(info.release, release);
  assert.equal(info.hasKey, true);
  for (const value of Object.values(env)) assert.ok(!JSON.stringify(info).includes(value));
});

test("the same permanent voice reaches Gemini, Groq and Workers AI for a regular account", async () => {
  const { ULTRON_VOICE } = await import("./identity.js");
  const prompts = [];
  const { env, post } = await e2eSetup({
    gemini: init => {
      prompts.push(JSON.parse(init.body).systemInstruction.parts[0].text);
      return httpError(429, "Busy")();
    },
    groq: init => {
      const messages = JSON.parse(init.body).messages;
      assert.equal(messages[0].role, "system");
      assert.equal(messages.at(-1).role, "user");
      prompts.push(messages[0].content);
      return httpError(503, "Busy")();
    },
  });
  const res = await post(env({
    GROQ_API_KEY: "test-fallback",
    AI: { run: async (_model, { messages }) => {
      assert.equal(messages[0].role, "system");
      assert.equal(messages.at(-1).role, "user");
      prompts.push(messages[0].content);
      return { response: "Hi!" };
    } },
  }), [{ role: "system", content: "Keep it short." }, { role: "user", content: "Hey" }]);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Hi!/);
  assert.ok(prompts.length >= 3);
  for (const prompt of prompts) {
    assert.ok(prompt.includes("Keep it short."));
    assert.equal(prompt.split(ULTRON_VOICE).length, 2);
  }
});

test("Code uses signed owner identity, the shared quotas and a dedicated JSON prompt", async () => {
  const sent = [];
  const { token } = await authSetup({ onFetch: async (url, init) => {
    assert.match(url, /generativelanguage\.googleapis\.com/);
    sent.push(JSON.parse(init.body));
    return ok('{"action":"finish","summary":"Inspected"}')();
  } });
  const limiter = { limit: async () => ({ success: true }) };
  const env = { GOOGLE_CLIENT_ID: CLIENT_ID, GEMINI_API_KEY: FAKE_KEY, ULTRON_OWNER_EMAIL: "owner@example.com",
    ULTRON_USER_LIMITER: limiter, ULTRON_IP_LIMITER: limiter, AI: { run() { throw new Error("Image mode must never run"); } } };
  const body = { task: "Generate an image of a code editor", files: ["index.html"], history: [], changed: [], round: 1, testFile: "", readOnly: true };
  const post = (input, vars = {}, auth = token) => W.default.fetch(new Request("https://worker.test/code/step", {
    method: "POST", headers: { Authorization: "Bearer " + auth }, body: JSON.stringify(input),
  }), { ...env, ...vars }, { waitUntil() {} });
  assert.equal((await post(body, {}, "")).status, 401);
  assert.equal((await post(body, { ULTRON_OWNER_EMAIL: "other@example.com" })).status, 403);
  assert.equal((await post(body, { ULTRON_OWNER_EMAIL: "" })).status, 503);
  assert.equal((await post(body, { ULTRON_USER_LIMITER: null })).status, 503);
  assert.equal((await post(body, { ULTRON_IP_LIMITER: { limit: async () => ({ success: false }) } })).status, 429);
  for (const extra of [{ messages: [] }, { round: 9 }, { deviceTools: true }, { skills: [] }, { enableTools: true }, { model: "custom" }]) {
    assert.equal((await post({ ...body, ...extra })).status, 400);
  }
  assert.equal((await post({ ...body, task: "a".repeat(225000) })).status, 413);
  assert.equal(sent.length, 0);
  const res = await post(body);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Inspected/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].generationConfig.responseMimeType, "application/json");
  assert.match(sent[0].systemInstruction.parts[0].text, /Read only/);
  assert.equal(sent[0].tools, undefined);
  assert.deepEqual(JSON.parse(sent[0].contents[0].parts[0].text), body);
});

test("Code requests retain text provider fallback without adding tools", async () => {
  const { token } = await authSetup({ onFetch: async (url, init) => {
    if (url.includes("generativelanguage")) return httpError(429, "Busy")();
    assert.match(url, /api\.groq\.com/);
    const request = JSON.parse(init.body);
    assert.equal(request.tools, undefined);
    assert.match(request.messages[0].content, /ULTRON Code/);
    return groqOk();
  } });
  const limiter = { limit: async () => ({ success: true }) };
  const res = await W.default.fetch(new Request("https://worker.test/code/step", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ task: "Review files", readOnly: false, files: ["test.js"], testFile: "", changed: [], round: 1, history: [] }),
  }), { GOOGLE_CLIENT_ID: CLIENT_ID, GEMINI_API_KEY: FAKE_KEY, GROQ_API_KEY: "test-groq-fallback",
    ULTRON_OWNER_EMAIL: "owner@example.com", ULTRON_USER_LIMITER: limiter, ULTRON_IP_LIMITER: limiter }, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /from groq/);
});

test("coding and document requests keep source, screen and PDF context out of the image generators", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } };
  const pdf = { type: "image_url", image_url: { url: "data:application/pdf;base64,AQID" } };
  for (const [text, ...files] of [
    ["Fix this code using the screenshot", image],
    ["Make my app look like this image", image],
    ["How do I change this background in CSS?", image],
    ["Fix this error", image],
    ["Make this caption clearer", pdf],
    ["Improve my logo", image, pdf],
    ["Review the design\n\nFILE: demo.js\n// create an image", image],
    ["Try this\n\nFILE: demo.js\n// create an image"],
    ["Make an image upload component in React"],
    ["Create a website for a photo studio"],
    ["Generate a photo gallery"],
  ]) {
    const messages = [{ role: "user", content: [{ type: "text", text }, ...files] }];
    assert.equal(W.detectImageGenerationRequest(messages), null, text);
    assert.equal(W.detectImageEditRequest(messages), null, text);
  }
  assert.ok(W.detectImageGenerationRequest([{ role: "user", content: "Create an icon for my app" }]));
  for (const text of ["Remove the background", "Create a poster using this picture"]) {
    const request = W.detectImageEditRequest([{ role: "user", content: [{ type: "text", text }, image] }]);
    assert.deepEqual([...request.images[0].bytes], [1, 2, 3]);
  }
});

test("mixed attachments reach the text model intact and invalid references fail before model requests", async () => {
  let parts;
  const t = await e2eSetup({
    gemini: init => {
      parts = JSON.parse(init.body).contents.at(-1).parts;
      return okStream([sse("reviewed", { finishReason: "STOP" })]);
    },
    groq: () => { throw new Error("Unexpected backup"); },
  });
  const post = (text, ...urls) => t.post(t.env(), [{ role: "user", content: [
    { type: "text", text }, ...urls.map(url => ({ type: "image_url", image_url: { url } })),
  ] }]);
  const image = "data:image/png;base64,AQID";
  const answer = await post("Fix this problem", "data:application/pdf;base64,BAUG", image);
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /reviewed/);
  assert.deepEqual(parts.slice(1).map(p => p.inlineData), [
    { mimeType: "application/pdf", data: "BAUG" }, { mimeType: "image/png", data: "AQID" },
  ]);
  assert.equal((await post("Edit the photo", "data:image/png;base64,INVALID!")).status, 400);
  assert.equal((await post("Edit the photo", ...Array(5).fill(image))).status, 400);
  assert.equal((await post("Remove the background", "data:image/png;base64,A")).status, 400);
  assert.equal(t.seen.gemini, 1);
});

test("cancelling a live Gemini response after the first text stops the source", async () => {
  let cancelled = false;
  const t = await e2eSetup({
    gemini: () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(sse("in progress"))); },
      cancel() { cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } }),
    groq: () => { throw new Error("No fallback after partial text"); },
  });
  const reply = await t.post(t.env());
  assert.equal(reply.status, 200);
  const reader = reply.body.getReader();
  let text = "";
  while (!text.includes("in progress")) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    text += new TextDecoder().decode(value);
  }
  await reader.cancel();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cancelled);
  assert.equal(t.seen.gemini, 1);
  assert.equal(t.seen.groq, 0);
});
