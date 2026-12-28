import assert from "node:assert/strict";
import { test } from "node:test";
import { serveChat } from "../chat-stream.js";

const encode = value => new TextEncoder().encode(value);
const settle = () => new Promise(resolve => setImmediate(resolve));
const partial = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
const done = "data: [DONE]\n\n";
const asStream = body => new Response(body, { headers: { "Content-Type": "text/event-stream", "X-Example": "yes" } });

function scenario(t, changes = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
  const parent = new AbortController(), logs = [];
  let stream, cancelled = false, signal;
  const run = async (request, trace) => {
    signal = request;
    trace.provider = "private input must not reach logs";
    return asStream(new ReadableStream({
      start(controller) { stream = controller; },
      cancel() { cancelled = true; },
    }));
  };
  const response = serveChat({
    started: Date.now(), budgetMs: 55_000, heartbeatMs: 15_000, parent: parent.signal, codeStep: false,
    errorBody: (code, message) => ({ error: { code, message } }),
    fail: (code, message) => Response.json({ error: { code, message } }, { status: code }),
    log: (name, fields) => logs.push({ name, ...fields }), run, ...changes,
  });
  return {
    response, logs, parent,
    send: async frame => { stream.enqueue(encode(frame)); await settle(); },
    close: () => stream.close(),
    tick: async ms => { t.mock.timers.tick(ms); await settle(); },
    isCancelled: () => cancelled, aborted: () => signal.aborted,
  };
}

test("a slow sign-in or request body gets a 504 even if the underlying promise ignores abort", async t => {
  let signal;
  const s = scenario(t, { run: context => { signal = context; return new Promise(() => {}); } });
  await s.tick(55000);
  const response = await s.response;
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, 504);
  assert.ok(signal.aborted);
});

test("an expired budget and an already cancelled caller never start provider work", async t => {
  let calls = 0;
  const expired = scenario(t, { started: 900000, run: async () => calls++ });
  assert.equal((await expired.response).status, 504);
  const response = await serveChat({
    started: Date.now(), parent: AbortSignal.abort(), budgetMs: 5000,
    fail: code => code, run: async () => calls++,
  });
  assert.equal(response, 499);
  assert.equal(calls, 0);
});

test("a quiet stream emits keepalives, one timeout and one terminator, then cancels the source", async t => {
  const s = scenario(t);
  const answer = (await s.response).text();
  await settle();
  for (const wait of [15000, 15000, 15000, 10000]) await s.tick(wait);
  const text = await answer;
  assert.ok(text.startsWith(": keepalive\n\n"));
  assert.equal(text.match(/"code":504/g)?.length, 1);
  assert.equal(text.match(/\[DONE\]/g)?.length, 1);
  assert.ok(s.isCancelled() && s.aborted());
  assert.equal(s.logs[0].name, "chat.interrupted");
});

test("productive chat may outlast the first-response limit and measures completion at DONE", async t => {
  const s = scenario(t);
  const response = await s.response;
  assert.equal(response.headers.get("X-Example"), "yes");
  const answer = response.text();
  await s.tick(40000);
  await s.send(partial);
  await s.tick(40000);
  assert.equal(s.logs.length, 0);
  await s.send(partial + done);
  const text = await answer;
  assert.equal(text.match(/hello/g)?.length, 2);
  assert.ok(text.endsWith(done));
  assert.equal(s.logs[0].name, "chat.completed");
  assert.equal(s.logs[0].latencyMs, 80000);
  assert.equal(s.logs[0].firstTextMs, 40000);
  assert.doesNotMatch(JSON.stringify(s.logs), /hello|private input/);
});

test("partial JSON never extends the total Code step deadline", async t => {
  const s = scenario(t, { codeStep: true });
  const answer = (await s.response).text();
  await s.tick(40000);
  await s.send(partial);
  await s.tick(15000);
  assert.match(await answer, /"code":504/);
  assert.ok(s.aborted());
});

test("role metadata and upstream comments cannot keep a stalled answer alive", async t => {
  const s = scenario(t);
  const answer = (await s.response).text();
  await s.send(partial);
  await s.tick(39000);
  await s.send('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n: keepalive\n\n');
  await s.tick(16000);
  assert.match(await answer, /"code":504/);
  assert.equal(s.logs.length, 1);
});

test("a caller disconnect after the first frame immediately cancels the upstream reader", async t => {
  const s = scenario(t);
  const answer = (await s.response).text();
  await s.send(partial);
  s.parent.abort();
  assert.equal(await answer, partial);
  assert.ok(s.isCancelled() && s.aborted());
  await s.tick(60000);
  assert.equal(s.logs.length, 1);
  assert.equal(s.logs[0].status, 499);
});

test("explicit reader cancellation tears down the request even with an outstanding read", async t => {
  const s = scenario(t);
  const reader = (await s.response).body.getReader();
  const pending = reader.read();
  await reader.cancel();
  assert.equal((await pending).done, true);
  assert.ok(s.isCancelled() && s.aborted());
});

test("a truncated stream ends with an explicit error", async t => {
  const s = scenario(t);
  const answer = (await s.response).text();
  await s.send(partial);
  s.close();
  const text = await answer;
  assert.match(text, /"code":502/);
  assert.ok(text.endsWith(done));
});

test("an upstream error gets one terminator and no additional timeout", async t => {
  const s = scenario(t);
  const answer = (await s.response).text();
  const error = 'data: {"error":{"message":"unavailable","code":503}}\n\n';
  await s.send(error);
  await s.tick(60000);
  assert.equal(await answer, error + done);
  assert.equal(s.logs.length, 1);
});
