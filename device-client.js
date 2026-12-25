// ULTRON device client: the browser side of the local Android agent.
//
// Rules this file keeps:
//  - The token lives in this closure only. No storage, no cookies, no URL, no state,
//    no logs, and it never goes to the Cloudflare Worker.
//  - Only 127.0.0.1 or localhost over http is allowed. No other host.
//  - One action at a time, never retried automatically, and only after approval.
//  - runAction needs a one-shot permit. Only runDeviceLoop can make a permit, and
//    only after its approval callback returns true. The permit is bound to the
//    approved action and its arguments, expires quickly, and is used once.
//  - The signed action id is reused as the agent request id, so the agent can refuse
//    a duplicate until the signed proof expires.
//  - A screenshot does not stay only on this computer. It is resized here, then sent
//    to the Cloudflare Worker and to Google Gemini so the model can see the screen.
(function (global) {
  "use strict";

  var DEFAULT_AGENT_URL = "http://127.0.0.1:8765";
  var DEFAULT_TIMEOUT_MS = 30000;
  var ACTION_TIMEOUT_MS = 150000; // 45 s approval, probe, two checks and up to three 20 s ADB steps
  var MAX_ACTIONS_PER_TURN = 3;
  var MAX_SCREENSHOT_CHARS = 1900000; // the Worker rejects 2,000,000 base64 characters
  var TOKEN_HEADER = "x-ultron-agent-token";
  var REQUEST_ID_HEADER = "x-ultron-request-id";
  var ACTION_NAMES = ["open_app", "screenshot", "tap", "swipe"];
  var ACTION_SET = new Set(ACTION_NAMES);
  var PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  var DEVICE_ID_RE = /^dev-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  var COORD_MAX = 10000;
  var SWIPE_MS = { min: 50, max: 3000 };
  var PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}(\.[A-Za-z0-9_]{1,40}){1,6}$/;
  var PERMIT_TTL_MS = 60000;
  var PERMIT_RE = /^[a-f0-9]{32}$/;

  var token = "";
  var agentBase = DEFAULT_AGENT_URL;
  // Permits live in this closure only. Nothing here is exported, so a page script
  // cannot mint one. An entry stays after use so a repeat is reported as used.
  var permits = new Map();

  function clientError(code, message, extra) {
    var error = new Error(message);
    error.code = code;
    if (extra) {
      for (var key in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, key)) error[key] = extra[key];
      }
    }
    return error;
  }

  function abortError() {
    return clientError("stopped", "Stopped.", { stopped: true });
  }

  function prunePermits(now) {
    permits.forEach(function (entry, key) {
      if (entry.expiresAt <= now) permits.delete(key);
    });
  }

  function randomPermitToken() {
    if (!global.crypto || typeof global.crypto.getRandomValues !== "function") {
      throw clientError("no_crypto", "This browser cannot make a secure approval permit.");
    }
    var bytes = new Uint8Array(16);
    global.crypto.getRandomValues(bytes);
    var text = "";
    for (var index = 0; index < bytes.length; index++) {
      var part = bytes[index].toString(16);
      text += part.length === 1 ? "0" + part : part;
    }
    return text;
  }

  // Makes one permit for one approved request. Not exported: only runDeviceLoop
  // calls this, after the approval callback returned true.
  function mintPermit(request) {
    var now = Date.now();
    if (!Number.isInteger(request.expiresAt) || request.expiresAt <= now) {
      throw clientError("expired_frame", "This phone action expired before approval.");
    }
    prunePermits(now);
    var action = frameActionName(request.name);
    var clean = validateArguments(action, request.args);
    var permit = randomPermitToken();
    permits.set(permit, {
      requestId: request.id,
      binding: action + "\n" + JSON.stringify(clean),
      expiresAt: Math.min(now + PERMIT_TTL_MS, request.expiresAt),
      used: false,
    });
    return permit;
  }

  // Checks and consumes one permit. The check runs before any network request.
  function consumePermit(permit, name, args, requestId) {
    if (typeof permit !== "string" || !PERMIT_RE.test(permit)) {
      throw clientError("approval_required", "This phone action was not approved. Ask for approval again.");
    }
    var entry = permits.get(permit);
    if (!entry) throw clientError("approval_required", "This phone action was not approved. Ask for approval again.");
    if (entry.used) throw clientError("permit_used", "This approval was already used. Ask for approval again.");
    entry.used = true;
    if (Date.now() > entry.expiresAt) throw clientError("permit_expired", "This approval expired. Ask for approval again.");
    var clean = validateArguments(name, args);
    if (entry.requestId !== requestId || entry.binding !== name + "\n" + JSON.stringify(clean)) {
      throw clientError("permit_mismatch", "This approval is for a different action. Ask for approval again.");
    }
    return clean;
  }

  // Only the local agent address is accepted. Anything else is a hard error.
  function normalizeAgentUrl(value) {
    var raw = typeof value === "string" ? value.trim() : "";
    var url;
    try {
      url = new URL(raw || DEFAULT_AGENT_URL);
    } catch (_) {
      throw clientError("invalid_url", "Enter the local agent address, for example http://127.0.0.1:8765.");
    }
    if (url.protocol !== "http:") throw clientError("invalid_url", "The local agent uses http, not " + url.protocol.replace(":", "") + ".");
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw clientError("invalid_url", "The local agent must run on 127.0.0.1 or localhost.");
    if (url.username || url.password) throw clientError("invalid_url", "The address must not contain a user name or password.");
    if (url.pathname !== "/" && url.pathname !== "") throw clientError("invalid_url", "Use the agent address without a path.");
    if (url.search || url.hash) throw clientError("invalid_url", "Use the agent address without a query or fragment.");
    var port = url.port || "8765";
    if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw clientError("invalid_url", "The agent port is not valid.");
    return "http://" + url.hostname + ":" + port;
  }

  function setToken(value) {
    clearToken();
    var candidate = typeof value === "string" ? value.trim() : "";
    if (/^[\x21-\x7e]{32,}$/.test(candidate)) token = candidate;
    return hasToken();
  }

  function clearToken() {
    permits.clear();
    token = "";
  }

  function hasToken() {
    return token.length >= 32;
  }

  function getAgentUrl() {
    return agentBase;
  }

  function setAgentUrl(value) {
    var next = normalizeAgentUrl(value);
    if (next !== agentBase) clearToken();
    agentBase = next;
    return agentBase;
  }

  function isPngBase64(value) {
    if (typeof value !== "string" || value.length < 24) return false;
    var head;
    try { head = atob(value.slice(0, 16)); } catch (_) { return false; }
    if (head.length < PNG_MAGIC.length) return false;
    for (var index = 0; index < PNG_MAGIC.length; index++) {
      if (head.charCodeAt(index) !== PNG_MAGIC[index]) return false;
    }
    return true;
  }

  // The Worker names the tools device_tap and so on. The agent uses tap.
  function frameActionName(name) {
    return typeof name === "string" && name.indexOf("device_") === 0 ? name.slice(7) : "";
  }

  function isDeviceRequest(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) return false;
    if (typeof request.id !== "string" || !DEVICE_ID_RE.test(request.id)) return false;
    if (!ACTION_SET.has(frameActionName(request.name))) return false;
    if (!request.args || typeof request.args !== "object" || Array.isArray(request.args)) return false;
    if (!Number.isInteger(request.round) || request.round < 1 || request.round > MAX_ACTIONS_PER_TURN) return false;
    if (!Number.isInteger(request.expiresAt) || request.expiresAt <= 0) return false;
    if (typeof request.sub !== "string" || !request.sub || request.sub.length > 255) return false;
    if (typeof request.signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(request.signature)) return false;
    return true;
  }

  function validateArguments(name, args) {
    if (!ACTION_SET.has(name)) throw clientError("invalid_action", "Unknown device action.");
    var raw = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    var expected = name === "open_app" ? ["packageName"]
      : name === "tap" ? ["x", "y"]
      : name === "swipe" ? ["x1", "y1", "x2", "y2", "durationMs"]
      : [];
    var keys = Object.keys(raw);
    for (var index = 0; index < keys.length; index++) {
      if (expected.indexOf(keys[index]) === -1) throw clientError("invalid_action", "Unexpected device argument: " + keys[index]);
    }
    var clean = {};
    for (var keyIndex = 0; keyIndex < expected.length; keyIndex++) {
      var key = expected[keyIndex];
      var value = raw[key];
      if (key === "packageName") {
        if (typeof value !== "string" || !PACKAGE_RE.test(value)) {
          throw clientError("invalid_action", "The package name is not valid.");
        }
        clean[key] = value;
        continue;
      }
      var min = key === "durationMs" ? SWIPE_MS.min : 0;
      var max = key === "durationMs" ? SWIPE_MS.max : COORD_MAX;
      if (!Number.isInteger(value) || value < min || value > max) throw clientError("invalid_action", "The value for " + key + " is not valid.");
      clean[key] = value;
    }
    return clean;
  }

  function describeRequest(request) {
    var args = request && request.args ? request.args : {};
    var action = frameActionName(request && request.name);
    if (action === "screenshot") return "Take a screenshot of the phone screen";
    if (action === "open_app") return "Open the app " + args.packageName;
    if (action === "tap") return "Tap the screen at (" + args.x + ", " + args.y + ")";
    if (action === "swipe") return "Swipe from (" + args.x1 + ", " + args.y1 + ") to (" + args.x2 + ", " + args.y2 + ") over " + args.durationMs + " ms";
    return "Unknown phone action";
  }

  function combineSignals(signal, timeoutMs) {
    var controller = new AbortController();
    var timedOut = false;
    var stopped = false;
    var timer = setTimeout(function () { timedOut = true; controller.abort(); }, timeoutMs);
    var onAbort = function () { stopped = true; controller.abort(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    return {
      signal: controller.signal,
      timedOut: function () { return timedOut; },
      stopped: function () { return stopped; },
      cleanup: function () {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      },
    };
  }

  function mapHttpError(status, body, path) {
    var message = body && typeof body.error === "string" ? body.error : "";
    if (status === 401) return clientError("unauthorized", "The agent rejected the token. Copy the token from the agent window again.", { status: status });
    if (status === 403) {
      if (/origin/i.test(message)) {
        return clientError("origin_blocked", "The agent refused this page origin. Add it to ULTRON_AGENT_ORIGINS on the computer.", { status: status });
      }
      return clientError("agent_denied", message || "The local agent refused this phone action.", { status: status, path: path });
    }
    if (status === 408) return clientError("agent_timeout", "The agent timed out before the action started.", { status: status });
    if (status === 409) return clientError("duplicate", "The agent already ran this action id, or another action is still running.", { status: status });
    if (status === 413) return clientError("too_large", "The agent rejected the request because it was too large.", { status: status });
    if (status === 429) return clientError("busy", message || "The agent is busy with another action. Wait a moment.", { status: status });
    return clientError("agent_error", "The agent answered HTTP " + status + (message ? ": " + message : "."), { status: status, path: path });
  }

  async function send(path, init, options) {
    options = options || {};
    if (!token) throw clientError("no_token", "Connect the local agent first.");
    var guard = combineSignals(options.signal, options.timeoutMs || DEFAULT_TIMEOUT_MS);
    var headers = { "content-type": "application/json", "cache-control": "no-store" };
    headers[TOKEN_HEADER] = token;
    if (options.requestId) headers[REQUEST_ID_HEADER] = options.requestId;
    var response;
    var body;
    try {
      response = await global.fetch(agentBase + path, {
        method: init.method || "GET",
        headers: headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: guard.signal,
        mode: "cors",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      try { body = await response.json(); } catch (error) {
        if (guard.stopped() || guard.timedOut()) throw error;
        if (response.ok) throw clientError("invalid_response", "The local agent returned unreadable data.", { uncertain: path === "/action" });
      }
    } catch (error) {
      if (guard.stopped()) throw abortError();
      if (guard.timedOut()) {
        throw clientError("timeout", "The local agent did not answer in time.", { uncertain: path === "/action" });
      }
      if (error && error.code === "invalid_response") throw error;
      throw clientError("unreachable", "Could not reach the local agent at " + agentBase + ". Is it running on this computer?", { uncertain: path === "/action" });
    } finally {
      guard.cleanup();
    }
    if (!response.ok) throw mapHttpError(response.status, body, path);
    return body || {};
  }

  async function health(options) {
    var body = await send("/health", { method: "GET" }, options);
    if (!body || body.ok !== true) throw clientError("agent_error", "The agent health check failed.");
    if (body.protocol !== 1 || !Array.isArray(body.actions) || !ACTION_NAMES.every(function (name) { return body.actions.includes(name); })) {
      throw clientError("incompatible", "Update the local agent. Its protocol or supported actions do not match this page.");
    }
    return { ok: true, actions: body.actions.slice(), serial: body.serial || null, protocol: body.protocol, adbReady: body.adbReady, adbStatus: body.adbStatus };
  }

  async function verifyRequest(request, options) {
    if (!isDeviceRequest(request)) throw clientError("invalid_frame", "The Worker sent an invalid device request.");
    var body = await send("/verify", { method: "POST", body: { proof: devicePendingBody(request) } }, {
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs,
      requestId: request.id,
    });
    if (!body || body.verified !== true) throw clientError("invalid_signature", "The local agent could not verify this Worker-signed phone action.");
    return true;
  }

  // Runs one approved action. It never retries: a timeout or a dropped connection is
  // reported as uncertain, because the phone may have run the command already.
  // A valid one-shot permit is required before any network call is made.
  async function runAction(name, args, options) {
    options = options || {};
    var clean = consumePermit(options.permit, name, args, options.requestId);
    var requestId = options.requestId;
    if (requestId !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(String(requestId))) {
      throw clientError("invalid_id", "The action id is not valid.");
    }
    var proof = options.proof;
    if (!proof || proof.name !== "device_" + name || proof.id !== requestId || !Number.isInteger(proof.round) || proof.round < 1 || proof.round > MAX_ACTIONS_PER_TURN || proof.sub === undefined || JSON.stringify(validateArguments(name, proof.args)) !== JSON.stringify(clean)) {
      throw clientError("signature_required", "A complete Worker-signed action proof is required.");
    }
    var body = await send("/action", { method: "POST", body: { name: name, args: clean, proof: proof } }, {
      signal: options.signal,
      timeoutMs: options.timeoutMs || ACTION_TIMEOUT_MS,
      requestId: requestId,
    });
    if (!body || body.ok !== true || !body.result || body.result.ok !== true) {
      return { ok: false, action: name, error: (body && (body.error || (body.result && body.result.error))) || "The phone action failed." };
    }
    if (body.action !== name || body.result.action !== name || (name !== "screenshot" && body.result.exitCode !== 0)) {
      throw clientError("bad_result", "The local agent returned an unexpected action result.", { uncertain: true });
    }
    if (name === "screenshot") {
      var png = body.result.pngBase64;
      if (!isPngBase64(png)) throw clientError("bad_screenshot", "The agent returned data that is not a PNG.");
      return { ok: true, action: name, pngBase64: png };
    }
    return { ok: true, action: name, exitCode: 0 };
  }

  // Shrinks a screenshot with the injected encoder until it fits the Worker limit.
  // The encoder must return a PNG base64 string. No network calls happen here.
  async function resizeScreenshot(pngBase64, options) {
    options = options || {};
    var maxChars = options.maxChars || MAX_SCREENSHOT_CHARS;
    var encode = options.encode;
    if (typeof encode !== "function") throw clientError("no_encoder", "Screenshot resizing is not available in this browser.");
    if (!isPngBase64(pngBase64)) throw clientError("bad_screenshot", "The agent returned data that is not a PNG.");
    var current = pngBase64;
    var sides = [1280, 960, 720, 540, 400, 320];
    for (var index = 0; index < sides.length && current.length > maxChars; index++) {
      current = await encode(current, sides[index]);
      if (typeof current !== "string" || !isPngBase64(current)) throw clientError("bad_screenshot", "The resized screenshot is not a PNG.");
    }
    if (current.length > maxChars) throw clientError("screenshot_too_large", "The screenshot is still too large after resizing.");
    return current;
  }

  function devicePendingBody(request) {
    return {
      id: request.id,
      name: request.name,
      args: request.args,
      round: request.round,
      expiresAt: request.expiresAt,
      sub: request.sub,
      signature: request.signature,
    };
  }

  // These two fields stay in memory for the Worker round trip only. Keep them
  // separate from the fixed, independently verified local proof.
  function withCallMetadata(body, request) {
    if (request.callId) body.callId = request.callId;
    if (request.thoughtSignature) body.thoughtSignature = request.thoughtSignature;
    return body;
  }

  // PNG IHDR stores big-endian dimensions. Tell the model the original pixel
  // grid even if the image needs shrinking before upload.
  function screenshotDimensions(png) {
    if (typeof png !== "string" || png.length < 32) return {};
    var head;
    try { head = atob(png.slice(0, 32)); } catch (_) { return {}; }
    if (head.slice(12, 16) !== "IHDR") return {};
    function dimension(offset) {
      var n = 0;
      for (var i = offset; i < offset + 4; i++) n = n * 256 + head.charCodeAt(i);
      return n;
    }
    var width = dimension(16), height = dimension(20);
    if (!width || !height || width > COORD_MAX || height > COORD_MAX) return {};
    return { screenWidth: width, screenHeight: height };
  }

  // Runs one approved action and turns it into the result the Worker accepts.
  async function executeRequest(request, deps, signal, permit) {
    // The frame keeps the device_* name for the Worker; the agent gets the short name.
    var outcome = await deps.runAction(frameActionName(request.name), request.args, { requestId: request.id, signal: signal, permit: permit, proof: devicePendingBody(request) });
    if (!outcome || outcome.ok !== true) {
      return { id: request.id, name: request.name, ok: false, error: (outcome && outcome.error) || "The phone action failed." };
    }
    if (frameActionName(request.name) === "screenshot") {
      var png = outcome.pngBase64;
      var dimensions = screenshotDimensions(png);
      if (deps.prepareScreenshot) png = await deps.prepareScreenshot(png, signal);
      return Object.assign({ id: request.id, name: request.name, ok: true, pngBase64: png }, dimensions);
    }
    return { id: request.id, name: request.name, ok: true, exitCode: 0 };
  }

  // One turn: plan, approve, run, report, repeat. Stops at three actions.
  async function runDeviceLoop(options) {
    options = options || {};
    if (typeof options.sendRound !== "function") throw new Error("sendRound is required.");
    if (typeof options.approve !== "function") throw new Error("approve is required.");
    var deps = {
      runAction: options.runAction || runAction,
      prepareScreenshot: options.prepareScreenshot || null,
    };
    var maxActions = Math.min(options.maxActions || MAX_ACTIONS_PER_TURN, MAX_ACTIONS_PER_TURN);
    var handled = new Set();
    var history = [];
    var pending = null;
    var pendingResult = null;
    var round = 1;

    for (;;) {
      if (options.signal && options.signal.aborted) throw abortError();
      var reply = await options.sendRound({
        deviceRound: round,
        deviceTrail: pending ? history.slice(0, -1) : history.slice(),
        devicePending: pending ? withCallMetadata(devicePendingBody(pending), pending) : null,
        deviceResult: pendingResult,
      });
      if (!reply || reply.kind === "text") return { text: reply ? reply.text : "", trail: history.slice(), cancelled: false };
      if (reply.kind !== "device") throw clientError("bad_round", "The Worker returned an unknown device reply.");
      var request = reply.request;
      if (!isDeviceRequest(request)) throw clientError("invalid_frame", "The Worker sent an invalid device request.");
      if (handled.has(request.id)) throw clientError("repeated_action", "ULTRON asked for the same phone action twice. Stopped.");
      if (history.length >= maxActions) {
        if (options.onStop) options.onStop("limit");
        return { text: "I stopped after " + maxActions + " phone actions in one turn. Send another message if you want to continue.", trail: history.slice(), cancelled: true };
      }
      if (options.signal && options.signal.aborted) throw abortError();

      if (request.round !== round) throw clientError("invalid_frame", "The Worker returned an out-of-order phone action.");
      if (request.expiresAt <= Date.now()) throw clientError("expired_frame", "The phone action expired.");
      handled.add(request.id);
      // Verify directly through the local agent before asking for browser approval.
      // The local agent repeats this check before its own console prompt and ADB.
      await verifyRequest(request, { signal: options.signal });
      if (options.signal && options.signal.aborted) throw abortError();
      var approved = await options.approve(request, options.signal);
      if (approved !== true) {
        if (options.onStop) options.onStop("cancelled");
        return { text: "I did not run that phone action.", trail: history.slice(), cancelled: true };
      }
      if (options.signal && options.signal.aborted) throw abortError();

      // The permit is minted only here, after approval and before execution.
      var permit = mintPermit(request);
      var result = await executeRequest(request, deps, options.signal, permit);
      if (options.signal && options.signal.aborted) throw abortError();
      if (options.onResult) options.onResult(request, result);
      // Only the pending report needs pixel data. Subsequent rounds retain a summary.
      var summary = result.pngBase64 ? { ok: true, captured: true } : result;
      history.push(withCallMetadata({ name: request.name, args: request.args, result: summary }, request));
      pending = request;
      pendingResult = result;
      round = request.round + 1;
    }
  }

  global.ULTRONDeviceClient = {
    DEFAULT_AGENT_URL: DEFAULT_AGENT_URL,
    MAX_ACTIONS_PER_TURN: MAX_ACTIONS_PER_TURN,
    MAX_SCREENSHOT_CHARS: MAX_SCREENSHOT_CHARS,
    normalizeAgentUrl: normalizeAgentUrl,
    ACTION_NAMES: ACTION_NAMES.slice(),
    COORD_MAX: COORD_MAX,
    SWIPE_MS: { min: SWIPE_MS.min, max: SWIPE_MS.max },
    PACKAGE_RE: PACKAGE_RE,
    setToken: setToken,
    clearToken: clearToken,
    hasToken: hasToken,
    getAgentUrl: getAgentUrl,
    setAgentUrl: setAgentUrl,
    isDeviceRequest: isDeviceRequest,
    isPngBase64: isPngBase64,
    describeRequest: describeRequest,
    health: health,
    verifyRequest: verifyRequest,
    runAction: runAction,
    resizeScreenshot: resizeScreenshot,
    runDeviceLoop: runDeviceLoop,
  };
})(typeof window !== "undefined" ? window : globalThis);
