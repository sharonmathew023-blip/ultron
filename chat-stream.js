// One allowance for sign-in, request parsing, model selection, retries and
// first output. Only visible progress extends an ordinary chat. A Code step
// must fit its total budget because the client needs one complete JSON object.
const timeoutText = "ULTRON timed out waiting for a response. Please try again.";
const cancelledText = "Request cancelled.";
const providers = new Set(["gemini", "groq", "cloudflare-ai", "device", "connected-apps"]);

export async function serveChat({
  started, budgetMs, parent, codeStep, run, fail, errorBody, log, heartbeatMs = 15000,
}) {
  const request = new AbortController();
  const signal = request.signal;
  const deadline = started + budgetMs;
  const trace = {};
  let timer, interrupt;
  const interrupted = new Promise(resolve => { interrupt = resolve; });
  function stop() {
    interrupt();
    request.abort();
  }
  function cleanup() {
    clearTimeout(timer);
    parent?.removeEventListener("abort", stop);
  }
  function failed() {
    return parent?.aborted ? fail(499, cancelledText) : fail(504, timeoutText);
  }
  if (parent?.aborted || Date.now() >= deadline) return failed();
  parent?.addEventListener("abort", stop, { once: true });
  timer = setTimeout(stop, deadline - Date.now());
  let response;
  try {
    const pending = Promise.resolve(run(signal, trace)).then(result => {
      if (signal.aborted) result.body?.cancel().catch(() => {});
      return result;
    });
    response = await Promise.race([pending, interrupted]);
  } catch (error) {
    cleanup();
    if (signal.aborted) return failed();
    throw error;
  }
  if (!response || signal.aborted || Date.now() >= deadline) {
    cleanup();
    if (!signal.aborted) {
      stop();
      response?.body?.cancel().catch(() => {});
    }
    return failed();
  }
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    cleanup();
    return response;
  }

  const reader = response.body.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const opened = Date.now();
  let firstByteMs, firstTextMs, heartbeat, closed = false, output;
  let lastByte = opened;
  const done = "data: [DONE]\n\n";
  // Normalized upstream adapters emit complete SSE lines. Keep-alive
  // comments must never count as output or extend the idle deadline.
  function end(status, message) {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    cleanup();
    signal.removeEventListener("abort", onAbort);
    if (message) {
      const payload = JSON.stringify(errorBody(status, message));
      output.enqueue(encoder.encode("data: " + payload + "\n\n" + done));
    }
    if (status !== 499) output.close();
    if (!signal.aborted && status !== 200) request.abort();
    reader.cancel().catch(() => {});
    log(status === 200 ? "chat.completed" : "chat.interrupted", {
      provider: providers.has(trace.provider) ? trace.provider : "unknown",
      fallback: trace.fallback === true, status, codeStep: !!codeStep,
      headersMs: opened - started, firstByteMs, firstTextMs,
      streamMs: Date.now() - opened, latencyMs: Date.now() - started,
    });
  }
  function onAbort() {
    if (parent?.aborted) {
      end(499);
      output.close();
    } else end(504, timeoutText);
  }
  const stream = new ReadableStream({
    start(controller) {
      output = controller;
      signal.addEventListener("abort", onAbort, { once: true });
      heartbeat = setInterval(() => {
        if (!closed && controller.desiredSize > 0 && Date.now() - lastByte >= heartbeatMs) {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        }
      }, heartbeatMs);
      heartbeat.unref?.();
      timer.unref?.();
    },
    async pull(controller) {
      if (closed) return;
      try {
        const result = await reader.read();
        if (closed) return;
        if (result.done) return end(502, "The response ended unexpectedly. Please try again.");
        const text = decoder.decode(result.value, { stream: true });
        lastByte = Date.now();
        firstByteMs ??= lastByte - started;
        if (/^data:\s*\{"error"\s*:/m.test(text)) {
          controller.enqueue(result.value);
          if (!/^data:\s*\[DONE\]/m.test(text)) controller.enqueue(encoder.encode(done));
          return end(502);
        }
        if (/"content"\s*:\s*"[^"]/.test(text)) {
          firstTextMs ??= lastByte - started;
          if (!codeStep) {
            clearTimeout(timer);
            timer = setTimeout(stop, budgetMs);
            timer.unref?.();
          }
        }
        controller.enqueue(result.value);
        if (/^data:\s*\[DONE\]/m.test(text)) end(200);
      } catch {
        if (!closed) end(502, "The response was interrupted. Please try again.");
      }
    },
    cancel() { end(499); },
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}
