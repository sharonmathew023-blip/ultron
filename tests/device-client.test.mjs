// Run with:  node --test tests/device-client.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../device-client.js", import.meta.url), "utf8");
const indexHtml = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const agentSource = fs.readFileSync(new URL("../device-agent/agent.js", import.meta.url), "utf8");

const TOKEN = "t".repeat(48);
const PNG_16 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]).toString("base64");
const PNG_48 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]).toString("base64");
const FRAME = {
  id: "dev-11111111-2222-3333-4444-555555555555",
  name: "device_tap",
  args: { x: 540, y: 1200 },
  round: 1,
  expiresAt: Date.now() + 60_000,
  sub: "google-sub-test",
  signature: "A".repeat(43),
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function load({ fetchImpl, verifyImpl, now } = {}) {
  const calls = [];
  const fetchStub = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/verify")) return verifyImpl ? verifyImpl(String(url), init) : jsonResponse({ ok: true, verified: true });
    if (fetchImpl) return fetchImpl(String(url), init);
    return jsonResponse({ ok: true, protocol: 1, actions: ["open_app", "screenshot", "tap", "swipe"], serial: null });
  };
  const context = {
    URL, AbortController, setTimeout, clearTimeout, atob, btoa, Response,
    crypto: globalThis.crypto,
    ...(now ? { Date: { now } } : {}),
    fetch: fetchStub, console,
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  return { client: context.ULTRONDeviceClient, calls, context };
}

test("the token is required, stays in memory and never appears in storage or page source usage", () => {
  const { client } = load();
  assert.equal(client.setToken("short"), false);
  assert.equal(client.setToken(TOKEN), true);
  assert.equal(client.hasToken(), true);
  assert.equal(client.setToken(""), false);
  assert.equal(client.hasToken(), false);

  for (const banned of ["localStorage", "sessionStorage", "indexedDB", "document.cookie"]) {
    assert.equal(source.includes(banned), false, "device-client.js must not use " + banned);
  }
  assert.equal(/console\.(log|warn|error|info)/.test(source), false, "the client must not log");
  assert.match(indexHtml, /id="deviceTokenInput"[^>]*type="password"|type="password"[^>]*id="deviceTokenInput"/);
  assert.match(indexHtml, /if \(tokenInput\) tokenInput\.value = '';/, "the token field is cleared after connect");
  assert.match(indexHtml, /window\.addEventListener\('pagehide', \(\) => \{ disconnectDeviceAgent\(\); \}\);/, "pagehide clears the token");
  assert.equal(/state\.deviceToken|deviceToken:/.test(indexHtml), false, "the token never enters application state");
  assert.equal(/localStorage\.setItem\([^)]*token/i.test(indexHtml), false);
});

// Runs one approval round with a fake executor and returns the permit it received.
// The real runAction still needs this permit, so direct calls are tested below.
async function approvedPermit(client, frame = FRAME) {
  let permit = "";
  await client.runDeviceLoop({
    approve: async () => true,
    runAction: async (name, args, options) => { permit = options.permit; return { ok: true, action: name, exitCode: 0 }; },
    sendRound: (() => {
      let round = 0;
      return async () => {
        round += 1;
        return round === 1 ? { kind: "device", request: frame } : { kind: "text", text: "done" };
      };
    })(),
  });
  assert.match(permit, /^[a-f0-9]{32}$/);
  return { permit, proof: { ...frame } };
}

test("runAction refuses a direct call without an approval permit", async () => {
  const { client, calls } = load();
  client.setToken(TOKEN);
  await assert.rejects(client.runAction("tap", { x: 1, y: 2 }), (error) => error.code === "approval_required");
  await assert.rejects(client.runAction("tap", { x: 1, y: 2 }, { permit: "a".repeat(32) }), (error) => error.code === "approval_required");
  assert.equal(calls.length, 0, "no network call is made without a permit");
});

test("an approval permit is one-shot and bound to its action", async () => {
  const { client, calls } = load({
    fetchImpl: async () => jsonResponse({ ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } }),
  });
  client.setToken(TOKEN);
  const { permit, proof } = await approvedPermit(client);

  const first = await client.runAction("tap", { x: 540, y: 1200 }, { permit, proof, requestId: FRAME.id });
  assert.equal(first.ok, true);
  assert.equal(calls.length, 2, "the Worker proof is verified locally before the action request");
  await assert.rejects(client.runAction("tap", { x: 540, y: 1200 }, { permit, proof, requestId: FRAME.id }), (error) => error.code === "permit_used");
  assert.equal(calls.length, 2, "a reused permit never reaches the agent");

  const other = await approvedPermit(client);
  await assert.rejects(client.runAction("swipe", { x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 200 }, { permit: other.permit, proof: other.proof, requestId: FRAME.id }), (error) => error.code === "permit_mismatch");
  assert.equal(calls.filter(call => call.url.endsWith("/action")).length, 1, "a permit for another action never reaches the agent");
});

test("an expired approval permit is refused", async () => {
  let current = Date.now();
  const { client, calls } = load({ now: () => current });
  client.setToken(TOKEN);
  const { permit, proof } = await approvedPermit(client);
  current += 61_000;
  await assert.rejects(client.runAction("tap", { x: 540, y: 1200 }, { permit, proof, requestId: FRAME.id }), (error) => error.code === "permit_expired");
  assert.equal(calls.length, 1);
});

test("connects to the local agent with the token header", async () => {
  const { client, calls } = load();
  client.setAgentUrl("http://127.0.0.1:8765");
  client.setToken(TOKEN);
  const info = await client.health();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8765/health");
  assert.equal(calls[0].init.headers["x-ultron-agent-token"], TOKEN);
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(info.ok, true);
  assert.deepEqual(info.actions, ["open_app", "screenshot", "tap", "swipe"]);
});

test("only a local http address is accepted", () => {
  const { client } = load();
  assert.equal(client.setAgentUrl("http://localhost:8765"), "http://localhost:8765");
  assert.equal(client.setAgentUrl(""), "http://127.0.0.1:8765");
  for (const bad of ["http://evil.example:8765", "https://127.0.0.1:8765", "http://127.0.0.1:8765/action", "http://user:pass@127.0.0.1:8765", "http://10.0.0.5:8765"]) {
    assert.throws(() => client.setAgentUrl(bad), /address|localhost|http|path|password|query/i, bad);
  }
});

test("a 401 from the agent is reported and not retried", async () => {
  const { client, calls } = load({ fetchImpl: async () => jsonResponse({ ok: false, error: "A valid local agent token is required." }, 401) });
  client.setToken(TOKEN);
  await assert.rejects(client.health(), (error) => error.code === "unauthorized");
  assert.equal(calls.length, 1);
});

test("an invalid device frame is refused before approval", async () => {
  const { client } = load();
  let approved = 0;
  await assert.rejects(client.runDeviceLoop({
    approve: async () => { approved += 1; return true; },
    sendRound: async () => ({ kind: "device", request: { ...FRAME, name: "device_shell" } }),
  }), (error) => error.code === "invalid_frame");
  assert.equal(approved, 0);

  await assert.rejects(client.runDeviceLoop({
    approve: async () => { approved += 1; return true; },
    sendRound: async () => ({ kind: "device", request: { ...FRAME, id: "not-an-id" } }),
  }), (error) => error.code === "invalid_frame");
  await assert.rejects(client.runDeviceLoop({
    approve: async () => { approved += 1; return true; },
    sendRound: async () => ({ kind: "device", request: { ...FRAME, signature: "forged" } }),
  }), (error) => error.code === "invalid_frame");
  assert.equal(approved, 0);
});

test("a fabricated frame or unavailable Worker verification cannot reach approval", async () => {
  for (const verifyImpl of [
    async () => jsonResponse({ ok: true, verified: false }, 403),
    async () => { throw new Error("offline"); },
  ]) {
    const { client, calls } = load({ verifyImpl });
    client.setToken(TOKEN);
    let approvals = 0;
    let executions = 0;
    await assert.rejects(client.runDeviceLoop({
      approve: async () => { approvals++; return true; },
      runAction: async () => { executions++; return { ok: true }; },
      sendRound: async () => ({ kind: "device", request: FRAME }),
    }));
    assert.equal(approvals, 0);
    assert.equal(executions, 0);
    assert.equal(calls.length, 1, "no action call follows failed verification");
  }
});

test("a valid action runs once with the signed id, then the turn continues", async () => {
  const { client, calls } = load({
    fetchImpl: async () => jsonResponse({ ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } }),
  });
  client.setToken(TOKEN);
  const rounds = [];
  let approvals = 0;
  const run = await client.runDeviceLoop({
    approve: async (request) => { approvals += 1; assert.equal(request.id, FRAME.id); return true; },
    sendRound: async (context) => {
      rounds.push(context);
      if (rounds.length === 1) return { kind: "device", request: FRAME };
      return { kind: "text", text: "Tapped the screen." };
    },
  });
  assert.equal(run.text, "Tapped the screen.");
  assert.equal(approvals, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://127.0.0.1:8765/verify");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["x-ultron-agent-token"], TOKEN);
  assert.equal(calls[0].init.headers["x-ultron-request-id"], FRAME.id);
  assert.deepEqual(JSON.parse(calls[0].init.body), { proof: { ...FRAME } });
  assert.equal(calls[1].url, "http://127.0.0.1:8765/action");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].init.body), { name: "tap", args: { x: 540, y: 1200 }, proof: { ...FRAME } });

  assert.equal(rounds[1].deviceRound, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(rounds[1].devicePending)), {
    id: FRAME.id, name: FRAME.name, args: FRAME.args, round: FRAME.round, expiresAt: FRAME.expiresAt, sub: FRAME.sub, signature: FRAME.signature,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(rounds[1].deviceResult)), { id: FRAME.id, name: "device_tap", ok: true, exitCode: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(rounds[1].deviceTrail)), []);
});

test("a denied action is not run and ends the turn", async () => {
  const { client, calls } = load();
  client.setToken(TOKEN);
  const run = await client.runDeviceLoop({
    approve: async () => false,
    sendRound: async () => ({ kind: "device", request: FRAME }),
  });
  assert.equal(run.cancelled, true);
  assert.match(run.text, /did not run/i);
  assert.equal(calls.length, 1, "verification completed before the approval was denied");
});

test("a repeated action id is refused and never runs twice", async () => {
  const { client } = load();
  client.setToken(TOKEN);
  let runs = 0;
  let sends = 0;
  await assert.rejects(client.runDeviceLoop({
    approve: async () => true,
    runAction: async () => { runs += 1; return { ok: true, action: "tap", exitCode: 0 }; },
    sendRound: async () => { sends += 1; return { kind: "device", request: FRAME }; },
  }), (error) => error.code === "repeated_action");
  assert.equal(runs, 1);
  assert.equal(sends, 2);
});

const SMALL_FRAME = { ...FRAME, args: { x: 1, y: 2 } };

test("an agent timeout is reported as uncertain and is not retried", async () => {
  const { client, calls } = load({
    fetchImpl: (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }),
  });
  client.setToken(TOKEN);
  const { permit, proof } = await approvedPermit(client, SMALL_FRAME);
  await assert.rejects(client.runAction("tap", { x: 1, y: 2 }, { permit, proof, requestId: SMALL_FRAME.id, timeoutMs: 40 }), (error) => error.code === "timeout" && error.uncertain === true);
  assert.equal(calls.filter(call => call.url.endsWith("/action")).length, 1, "a timeout must not be retried");
});

test("409 and 429 from the agent are clear errors", async () => {
  const conflict = load({ fetchImpl: async () => jsonResponse({ ok: false, error: "used" }, 409) });
  conflict.client.setToken(TOKEN);
  const conflictPermit = await approvedPermit(conflict.client, SMALL_FRAME);
  await assert.rejects(conflict.client.runAction("tap", { x: 1, y: 2 }, { ...conflictPermit, requestId: SMALL_FRAME.id }), (error) => error.code === "duplicate");

  const busy = load({ fetchImpl: async () => jsonResponse({ ok: false, error: "busy" }, 429) });
  busy.client.setToken(TOKEN);
  const busyPermit = await approvedPermit(busy.client, SMALL_FRAME);
  await assert.rejects(busy.client.runAction("tap", { x: 1, y: 2 }, { ...busyPermit, requestId: SMALL_FRAME.id }), (error) => error.code === "busy");

  const tooLarge = load({ fetchImpl: async () => jsonResponse({ ok: false, error: "large" }, 413) });
  tooLarge.client.setToken(TOKEN);
  const largePermit = await approvedPermit(tooLarge.client, SMALL_FRAME);
  await assert.rejects(tooLarge.client.runAction("tap", { x: 1, y: 2 }, { ...largePermit, requestId: SMALL_FRAME.id }), (error) => error.code === "too_large");
});

test("only three actions run per turn", async () => {
  const { client } = load();
  client.setToken(TOKEN);
  let runs = 0;
  let index = 0;
  const run = await client.runDeviceLoop({
    approve: async () => true,
    runAction: async () => { runs += 1; return { ok: true, action: "tap", exitCode: 0 }; },
    sendRound: async () => {
      index += 1;
      return { kind: "device", request: { ...FRAME, round: Math.min(index, 3), id: "dev-" + String(index).padStart(8, "0") + "-2222-3333-4444-555555555555" } };
    },
  });
  assert.equal(runs, 3);
  assert.equal(run.cancelled, true);
  assert.match(run.text, /after 3 phone actions/);
});

test("screenshots are resized until they fit and stay PNG", async () => {
  const { client } = load();
  const seen = [];
  const result = await client.resizeScreenshot(PNG_48, {
    maxChars: 40,
    encode: async (png, side) => { seen.push(side); return PNG_16; },
  });
  assert.equal(result, PNG_16);
  assert.deepEqual(seen, [1280]);
  assert.equal(result.length <= 40, true);
});

test("a screenshot that stays too large is refused", async () => {
  const { client } = load();
  await assert.rejects(client.resizeScreenshot(PNG_48, {
    maxChars: 40,
    encode: async () => PNG_48,
  }), (error) => error.code === "screenshot_too_large");
});

test("stop prevents the action and any queued round", async () => {
  const { client } = load();
  client.setToken(TOKEN);
  const controller = new AbortController();
  let runs = 0;
  await assert.rejects(client.runDeviceLoop({
    signal: controller.signal,
    approve: async () => { controller.abort(); return true; },
    runAction: async () => { runs += 1; return { ok: true, action: "tap", exitCode: 0 }; },
    sendRound: async () => ({ kind: "device", request: FRAME }),
  }), (error) => error.code === "stopped");
  assert.equal(runs, 0);

  const pre = new AbortController();
  pre.abort();
  let sent = 0;
  await assert.rejects(client.runDeviceLoop({
    signal: pre.signal,
    approve: async () => true,
    sendRound: async () => { sent += 1; return { kind: "text", text: "x" }; },
  }), (error) => error.code === "stopped");
  assert.equal(sent, 0);
});

test("the device round trip never sends the token or enableTools to the Worker", async () => {
  const { client } = load({
    fetchImpl: async () => jsonResponse({ ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } }),
  });
  client.setToken(TOKEN);
  const payloads = [];
  const workerRequest = async (context) => {
    payloads.push({
      deviceTools: true,
      deviceRound: context.deviceRound,
      deviceTrail: context.deviceTrail,
      ...(context.devicePending ? { devicePending: context.devicePending, deviceResult: context.deviceResult } : {}),
    });
    return payloads.length === 1 ? { kind: "device", request: FRAME } : { kind: "text", text: "done" };
  };
  await client.runDeviceLoop({ approve: async () => true, sendRound: workerRequest });
  const serialized = JSON.stringify(payloads);
  assert.equal(serialized.includes(TOKEN), false, "the token must never reach the Worker");
  assert.equal(serialized.includes("enableTools"), false, "device mode must not enable Composio");
  assert.match(indexHtml, /deviceTools: true,[\s\S]{0,80}deviceRound: context\.deviceRound,[\s\S]{0,80}deviceTrail: context\.deviceTrail/, "device fields are sent only through the device context");
});

test("normal chat and Composio paths are unchanged when no phone is connected", () => {
  assert.match(indexHtml, /if \(!deviceAgentConnected \|\| !client \|\| !client\.hasToken\(\)\) \{\n    return requestWorkerReply\(endpoint, messages, signal, onStatus, onChunk, toolSession, skillManifest\);/);
  assert.match(indexHtml, /composioSessionId: typeof toolSessionId === 'string' \? toolSessionId : '', enableTools: true/);
  assert.match(indexHtml, /function requestWorkerReply\(endpoint, messages, signal, onStatus, onChunk, toolSessionId, skillManifest, deviceContext\)/);
  assert.match(indexHtml, /if \(error\.network && deviceContext\) throw error;/);
});

test("approval cannot be left pending and Stop is a cancellation", () => {
  assert.match(indexHtml, /let cancelPendingDeviceApproval = null;/);
  assert.match(indexHtml, /if \(cancelPendingDeviceApproval\) cancelPendingDeviceApproval\(\);/);
  assert.match(indexHtml, /signal\.removeEventListener\('abort', onAbort\)/, "the abort listener is removed when approval settles");
  assert.match(indexHtml, /if \(run\.cancelled && signal && signal\.aborted\)/, "a Stop during approval is treated as a stop");
  assert.match(indexHtml, /stopError\.stopped = true;/);
});

test("the agent answers the private network preflight only for allowed origins", () => {
  assert.match(agentSource, /access-control-request-private-network/);
  assert.match(agentSource, /if \(origin && req\.headers\["access-control-request-private-network"\] === "true"\)/);
  assert.ok(agentSource.indexOf("allowedOrigins.has(clean)") > -1 && agentSource.indexOf("allowedOrigins.has(clean)") < agentSource.indexOf("access-control-allow-private-network"), "the origin allowlist runs before the private network header");
  assert.equal(/access-control-allow-origin"?\]? = "\*"/.test(agentSource), false, "no wildcard CORS");
});

test("non-origin 403 errors map to agent_denied and round-4 frames are rejected", async () => {
  const denied = load({
    fetchImpl: async () => jsonResponse({ ok: false, error: "The Worker did not sign this device action." }, 403),
  });
  denied.client.setToken(TOKEN);
  const permit = await approvedPermit(denied.client, SMALL_FRAME);
  await assert.rejects(
    denied.client.runAction("tap", { x: 1, y: 2 }, { ...permit, requestId: SMALL_FRAME.id }),
    (error) => error.code === "agent_denied" && /did not sign/i.test(error.message)
  );

  const originBlocked = load({
    fetchImpl: async () => jsonResponse({ ok: false, error: "This origin is not allowed." }, 403),
  });
  originBlocked.client.setToken(TOKEN);
  const originPermit = await approvedPermit(originBlocked.client, SMALL_FRAME);
  await assert.rejects(
    originBlocked.client.runAction("tap", { x: 1, y: 2 }, { ...originPermit, requestId: SMALL_FRAME.id }),
    (error) => error.code === "origin_blocked"
  );

  const round4 = load();
  assert.equal(round4.client.isDeviceRequest({ ...FRAME, round: 4 }), false);
  let approvals = 0;
  let executions = 0;
  await assert.rejects(
    round4.client.runDeviceLoop({
      approve: async () => { approvals += 1; return true; },
      runAction: async () => { executions += 1; return { ok: true }; },
      sendRound: async () => ({ kind: "device", request: { ...FRAME, round: 4 } }),
    }),
    (error) => error.code === "invalid_frame"
  );
  assert.equal(approvals, 0);
  assert.equal(executions, 0);
});

test("valid rounds 1, 2, 3 succeed sequentially and verifyRequest propagates 429/503 distinctly", async () => {
  const seq = load({
    fetchImpl: async () => jsonResponse({ ok: true, action: "tap", result: { action: "tap", ok: true, exitCode: 0 } }),
  });
  seq.client.setToken(TOKEN);
  let step = 0;
  const run = await seq.client.runDeviceLoop({
    approve: async () => true,
    sendRound: async () => {
      step += 1;
      if (step <= 3) {
        return { kind: "device", request: { ...SMALL_FRAME, id: `dev-0000000${step}-2222-3333-4444-555555555555`, round: step } };
      }
      return { kind: "text", text: "Done in 3 actions." };
    },
  });
  assert.equal(run.cancelled, false);
  assert.equal(run.trail.length, 3);
  assert.equal(run.text, "Done in 3 actions.");

  const rateLimited = load({
    verifyImpl: async () => jsonResponse({ ok: false, error: "Worker signature verification is rate-limited." }, 429),
  });
  rateLimited.client.setToken(TOKEN);
  await assert.rejects(rateLimited.client.verifyRequest(SMALL_FRAME), (err) => err.code === "busy" && /rate-limited/i.test(err.message));

  const unavailable = load({
    verifyImpl: async () => jsonResponse({ ok: false, error: "Worker signature verification is unavailable." }, 503),
  });
  unavailable.client.setToken(TOKEN);
  await assert.rejects(unavailable.client.verifyRequest(SMALL_FRAME), (err) => err.code === "agent_error" && err.status === 503);
});

test("refuses the wrong protocol and incomplete agent capabilities", async () => {
  for (const info of [{ protocol: 99, actions: ["tap"] }, { protocol: 1, actions: ["screenshot"] }]) {
    const { client, calls } = load({ fetchImpl: async () => jsonResponse({ ok: true, ...info }) });
    client.setToken(TOKEN);
    await assert.rejects(client.health(), e => e.code === "incompatible");
    assert.equal(calls[0].init.redirect, "error");
    client.setAgentUrl("http://localhost:8766");
    assert.equal(client.hasToken(), false);
  }
});

test("verification failure is never reported as a possibly executed phone action", async () => {
  const { client } = load({ verifyImpl: async () => { throw new Error("offline"); } });
  client.setToken(TOKEN);
  await assert.rejects(client.verifyRequest(FRAME), error => error.code === "unreachable" && !error.uncertain);
});

test("stale rounds cannot be approved and mismatched action responses cannot report success", async () => {
  const { client, calls } = load({
    fetchImpl: async () => jsonResponse({ ok: true, action: "swipe", result: { action: "swipe", ok: true, exitCode: 0 } }),
  });
  client.setToken(TOKEN);
  const run = request => client.runDeviceLoop({ approve: async () => true, sendRound: async () => ({ kind: "device", request }) });
  await assert.rejects(run({ ...FRAME, round: 2 }), e => e.code === "invalid_frame");
  assert.equal(calls.length, 0);
  await assert.rejects(run(FRAME), e => e.code === "bad_result" && e.uncertain);
  assert.equal(calls.length, 2);
});

test("a stalled response body times out and never retries the command", async () => {
  const { client, calls } = load({ fetchImpl: async (_, init) => ({
    ok: true,
    json: () => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
  }) });
  client.setToken(TOKEN);
  const permit = await approvedPermit(client);
  await assert.rejects(client.runAction("tap", FRAME.args, { ...permit, requestId: FRAME.id, timeoutMs: 30 }),
    e => e.code === "timeout" && e.uncertain);
  assert.equal(calls.filter(call => call.url.endsWith("/action")).length, 1);
});
