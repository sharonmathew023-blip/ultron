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
export { callGemini, callGeminiJson, callGroqFallback, makeHealth, memCooldowns, redact, errorBody, toOpenAIStream, toPublicOpenAIStream, buildModelChain, readStreamTextLimited, verifyGoogleIdToken, detectImageGenerationRequest, detectImageEditRequest, userStoreKey, validateUserMemory, validateConversationArchive, isAllowedBrowseUrl, readPublicPageForAgent, normalizeComposioRedirectUrl };
export function __reset() { memCooldowns.clear(); kvCooldownCache = { at: 0, map: {} }; }
export function __resetJwks() { googleJwksCache = null; googleJwksExpiresAt = 0; googleJwksFetchedAt = 0; googleJwksInflight = null; }
`;
const tmpFile = path.join(here, ".worker.under-test.mjs");
fs.writeFileSync(tmpFile, source);
process.on("exit", () => { try { fs.unlinkSync(tmpFile); } catch {} });
const W = await import(pathToFileURL(tmpFile).href);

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
  const { token } = await authSetup({
    email: "owner@example.com",
    onFetch: async (url, init) => {
      if (url === "https://connect.composio.dev/mcp") {
        const rpc = JSON.parse(init.body);
        if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200, headers: { "Content-Type": "application/json", "MCP-Session-Id": "mcp-1" } });
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        if (rpc.method === "tools/call" && rpc.params.name === "COMPOSIO_MANAGE_CONNECTIONS") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { status: "initiated", redirect_url: mockRedirectUrl } } }), { status: 200, headers: { "Content-Type": "application/json" } });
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
