import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const frontendPaths = ["../index.html", "../code-workspace.js", "../attachment-rules.js", "../skill-engine.js", "../skill-rules.js", "../builtin-skills.js"];
const frontend = frontendPaths.map(read).join("\n");
const worker = read("../worker.js");
const skillEngine = read("../skill-engine.js");
const wrangler = read("../wrangler.toml");

// Never commit recognizable provider credentials or provider model IDs into browser-delivered files.
const credentialPatterns = [
  /AIza[0-9A-Za-z_-]{30,}/,
  /gsk_[0-9A-Za-z]{20,}/,
  /sk-[0-9A-Za-z]{24,}/,
  /xox[baprs]-[0-9A-Za-z-]{20,}/
];
for (const pattern of credentialPatterns) {
  assert.equal(pattern.test(frontend), false, `browser bundle contains a credential matching ${pattern}`);
}

// The private Worker admin token must not be present in the browser UI or requests.
for (const fragment of ["accessTokenInput", "state.accessToken", "X-ULTRON-Admin-Token"]) {
  assert.equal(frontend.includes(fragment), false, `browser code must not contain ${fragment}`);
}
assert.match(frontend, /delete restored\.accessToken/, "legacy stored admin tokens are scrubbed on restore");
assert.ok(skillEngine.includes("if (!/\\.(md|txt)$/i.test(file.name))"), "direct skill uploads accept only .md and .txt");
assert.ok(skillEngine.includes("if (!/\\.(md|txt)$/i.test(fileName))"), "skill-pack entries accept only .md and .txt");
assert.doesNotMatch(skillEngine, /\\.\(md\|txt\|markdown\)/, "legacy .markdown extension is not accepted");
assert.match(frontend, /accept="\.md,\.txt,text\/markdown,text\/plain"/, "file picker matches the supported extensions");
assert.doesNotMatch(frontend, /localStorage\.setItem\(STORAGE_KEY,\s*JSON\.stringify\(state\)\)/, "raw state must never be persisted");
assert.doesNotMatch(frontend, /gemini-[a-z0-9.-]+/i, "provider model IDs must remain server-side");
assert.match(frontend, /model: \'auto\'/, "browser defaults to an abstract model tier");
assert.match(frontend, /<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc=/, 'artifact exports execute in an opaque sandbox');
assert.doesNotMatch(frontend, /new Blob\(\[code\]/, 'raw artifact HTML must not be opened directly as a blob');
assert.match(worker, /requestedTier === "reasoning"[\s\S]*requestedTier === "fast"/, "Worker resolves abstract tiers using server configuration");

// Worker secrets remain environment bindings; privileged routes use verified Google identity.
assert.match(worker, /env\.GEMINI_API_KEY/);
assert.match(worker, /env\.AI\.run/ , "FLUX uses the server-side Workers AI binding");
assert.match(worker, /@cf\/black-forest-labs\/flux-1-schnell/ , "image requests use FLUX Schnell");
assert.match(worker, /env\.COMPOSIO_API_KEY/);
assert.match(worker, /https:\/\/connect\.composio\.dev\/mcp/, "Composio uses the consumer MCP endpoint");
assert.match(worker, /"x-consumer-api-key": apiKey/, "consumer keys use the consumer authentication header");
assert.doesNotMatch(worker, /backend\.composio\.dev\/api\/v3\.1|["']x-api-key["']/, "consumer keys are never sent to the Platform REST API");
assert.match(worker, /COMPOSIO_MANAGE_CONNECTIONS/, "consumer MCP manages app connections");
assert.match(worker, /import \{ isReviewedComposioReadTool \} from "\.\/tool-registry\.js"/);
assert.match(worker, /if \(!isReviewedComposioReadTool\(slug\)\)/, "connected-app execution uses an exact reviewed read-tool allowlist");
assert.doesNotMatch(worker, /env\.ACCESS_TOKEN|X-ULTRON-Admin-Token/);
assert.match(worker, /function authenticateGoogleRequest\(/);
assert.match(worker, /function isUltronOwner\(/);
assert.match(worker, /path === "\/browse"[\s\S]*?isUltronOwner\(auth\.identity, env\)/);
assert.ok((worker.match(/isUltronOwner\(/g) || []).length >= 3, "Composio routes and tool execution must enforce owner identity");
assert.match(worker, /env\.ULTRON_OWNER_EMAIL/);

// Wrangler contains public configuration only, never secret assignments.
assert.doesNotMatch(wrangler, /(?:GEMINI_API_KEY|COMPOSIO_API_KEY|ACCESS_TOKEN|ULTRON_OWNER_EMAIL)\s*=/);
assert.match(wrangler, /\[ai\]\s+binding = "AI"/, "Workers AI binding is declared for deployments");

// Verify the configured default chain and that the chain builder preserves order.
assert.match(wrangler, /DEFAULT_MODEL = "gemini-3\.5-flash"/);
assert.match(wrangler, /FALLBACK_MODELS = "gemini-3\.6-flash,gemini-flash-lite-latest"/);
assert.match(worker, /const DEFAULT_MODEL = "gemini-3\.5-flash"/);
assert.match(worker, /const DEFAULT_FALLBACKS = "gemini-3\.6-flash,gemini-flash-lite-latest"/);
assert.match(worker, /add\(env\.FALLBACK_MODEL\)[\s\S]*FALLBACK_MODELS[^\n]*split\(\",\"\)/);

// Verify Worker URL HTTPS & trusted-origin enforcement, CDN SRI, and safe artifact title rendering.
const indexHtml = read("../index.html");
const cdnjsTags = indexHtml.match(/<(?:script|link)\b[^>]*https:\/\/cdnjs\.cloudflare\.com\/[^>]*>/gi) || [];
assert.ok(cdnjsTags.length >= 2, "expected version-pinned cdnjs assets in index.html");
for (const tag of cdnjsTags) {
  assert.match(tag, /\bintegrity="sha384-[A-Za-z0-9+/=]{64}"/, `cdnjs asset must declare sha384 SRI: ${tag}`);
  assert.match(tag, /\bcrossorigin="anonymous"/, `cdnjs asset must declare crossorigin="anonymous": ${tag}`);
}
assert.match(indexHtml, /function highlightCodeBlocks\(root\) \{[\s\S]*?if \(!highlighter \|\| !root\) return;/, "highlightCodeBlocks degrades gracefully if highlight.js fails to load");
const workerUrlHelperMatch = indexHtml.match(/const TRUSTED_WORKER_ORIGINS = [\s\S]*?function normalizeWorkerUrl\(value\) \{[\s\S]*?return url\.toString\(\);\n\}/);
assert.ok(workerUrlHelperMatch, "expected normalizeWorkerUrl helper in index.html");
const hostedCtx = { URL, location: { protocol: "https:", hostname: "sharonmathew023-blip.github.io", origin: "https://sharonmathew023-blip.github.io" } };
vm.runInNewContext(workerUrlHelperMatch[0], hostedCtx);
assert.equal(hostedCtx.normalizeWorkerUrl("https://openclaude-api.sharonmathew023.workers.dev"), "https://openclaude-api.sharonmathew023.workers.dev/chat/completions");
assert.equal(hostedCtx.normalizeWorkerUrl("https://openclaude-api.sharonmathew023.workers.dev/?x=1#y"), "https://openclaude-api.sharonmathew023.workers.dev/chat/completions");
assert.throws(() => hostedCtx.normalizeWorkerUrl("http://openclaude-api.sharonmathew023.workers.dev"), /HTTPS/);
assert.throws(() => hostedCtx.normalizeWorkerUrl("https://evil.example/chat/completions"), /not trusted/);
assert.throws(() => hostedCtx.normalizeWorkerUrl("http://127.0.0.1:8787"), /HTTPS/);
assert.throws(() => hostedCtx.normalizeWorkerUrl("https://user:pass@openclaude-api.sharonmathew023.workers.dev"), /credentials/);

const localCtx = { URL, location: { protocol: "http:", hostname: "localhost", origin: "http://localhost:8000" } };
vm.runInNewContext(workerUrlHelperMatch[0], localCtx);
assert.equal(localCtx.normalizeWorkerUrl("http://localhost:8787"), "http://localhost:8787/chat/completions");
assert.throws(() => localCtx.normalizeWorkerUrl("http://198.51.100.10:8787"), /HTTPS/);

const workerUrlDeclIdx = indexHtml.indexOf("const TRUSTED_WORKER_ORIGINS");
const readStoredStateIdx = indexHtml.indexOf("function readStoredState()");
assert.ok(workerUrlDeclIdx > -1 && readStoredStateIdx > -1 && workerUrlDeclIdx < readStoredStateIdx, "TRUSTED_WORKER_ORIGINS and normalizeWorkerUrl must be declared before readStoredState()");

const stateReloadSnippetMatch = indexHtml.match(/const TRUSTED_WORKER_ORIGINS = [\s\S]*?const THREAD_DB_VERSION = 1;/)?.[0];
const sanitizeMatch = indexHtml.match(/function sanitizeArtifactRecord\(raw[\s\S]*?function openArtifactPane\(targetArtifact\) \{[\s\S]*?\n\}/)?.[0];
const readStoredMatch = indexHtml.match(/function readStoredState\(\) \{[\s\S]*?return structuredClone\(defaultState\);\n\}\n\}/)?.[0];
assert.ok(stateReloadSnippetMatch && sanitizeMatch && readStoredMatch, "expected state initialization and readStoredState snippets in index.html");

const backingStore = new Map();
const makeReloadContext = () => {
  const ctx = {
    URL,
    structuredClone,
    console,
    location: { protocol: "https:", hostname: "sharonmathew023-blip.github.io", origin: "https://sharonmathew023-blip.github.io", hash: "" },
    localStorage: {
      getItem: (k) => (backingStore.has(k) ? backingStore.get(k) : null),
      setItem: (k, v) => backingStore.set(k, String(v)),
      removeItem: (k) => backingStore.delete(k),
    },
    activeStorageKey: "openclaude_worker_v3:user@example.com",
  };
  vm.runInNewContext(stateReloadSnippetMatch + "\n" + sanitizeMatch + "\n" + readStoredMatch + "\nthis.defaultWorkerUrl = defaultState.workerUrl;", ctx);
  return ctx;
};

const customTrustedUrl = "https://openclaude-api.sharonmathew023.workers.dev/v2/chat/completions";
const ctx1 = makeReloadContext();
ctx1.localStorage.setItem(ctx1.activeStorageKey, JSON.stringify({ workerUrl: customTrustedUrl }));
const reloadedValid = makeReloadContext().readStoredState();
assert.equal(reloadedValid.workerUrl, customTrustedUrl, "valid saved custom Worker URL must survive reload");

for (const [systemPrompt, expected] of [
  ["You are OpenClaude, a helpful, concise, open-source AI assistant.", ""],
  ["You are ULTRON, a helpful, concise AI assistant.", ""],
  ["Answer in Malayalam.", "Answer in Malayalam."],
]) {
  ctx1.localStorage.setItem(ctx1.activeStorageKey, JSON.stringify({ systemPrompt }));
  assert.equal(makeReloadContext().readStoredState().systemPrompt, expected);
}

const ctx2 = makeReloadContext();
ctx2.localStorage.setItem(ctx2.activeStorageKey, JSON.stringify({ workerUrl: "https://evil.example/chat/completions" }));
const reloadedUntrusted = makeReloadContext().readStoredState();
assert.equal(reloadedUntrusted.workerUrl, ctx2.defaultWorkerUrl, "untrusted saved Worker URL must be rejected on reload");

assert.match(indexHtml, /try \{ safeWorkerUrl = normalizeWorkerUrl\(saved\.workerUrl\); \} catch \(_\) \{\}/, "stored workerUrl is re-validated on restore");
assert.match(indexHtml, /validatedWorkerUrl = normalizeWorkerUrl\(rawWorkerUrl\)/, "settings save validates workerUrl");
assert.doesNotMatch(indexHtml, /onclick="openArtifactPane\(\)">[^<]*\$\{state\.activeArtifact\.title\}/, "artifact title must never be interpolated into innerHTML");
assert.match(indexHtml, /artifactBtn\.textContent = '⧉ Open Interactive Artifact: ' \+ artifactTitle/, "artifact pill sets title via textContent");

const composioHelperMatch = indexHtml.match(/const COMPOSIO_REDIRECT_ORIGINS = [\s\S]*?async function connectGithub\(\) \{[\s\S]*?button\.disabled = false; \}\n\}/)?.[0];
assert.ok(composioHelperMatch, "expected Composio redirect validation helper and connectGithub in index.html");
for (const badRedirect of [
  "http://connect.composio.dev/link/ln_1",
  "javascript:alert(1)",
  "https://user:pass@connect.composio.dev/link/ln_1",
  "https://connect.composio.dev:8443/link/ln_1",
  "https://evil.example/oauth",
  "https://connect.composio.dev.evil.example/link/ln_1",
]) {
  let navigated = false;
  const statusEl = { textContent: "" };
  const btnEl = { disabled: false };
  const ctx = {
    URL,
    window: {
      location: {
        _href: "https://sharonmathew023-blip.github.io/ultron/",
        set href(v) { navigated = true; this._href = v; },
        get href() { return this._href; },
      },
    },
    state: { composioSessionId: "sess-1" },
    saveState: () => {},
    composioRequest: async () => ({ connected: false, redirectUrl: badRedirect }),
    document: {
      getElementById: (id) => (id === "connectorStatus" ? statusEl : id === "connectGithubBtn" ? btnEl : null),
    },
  };
  vm.runInNewContext(composioHelperMatch, ctx);
  await ctx.connectGithub();
  assert.equal(navigated, false, "unsafe redirect URL must not trigger navigation: " + badRedirect);
  assert.match(statusEl.textContent, /^Connector error:/);
  assert.equal(btnEl.disabled, false);
}

console.log("security self-check: browser secret boundary, owner authorization, Wrangler secret hygiene, and model fallback order passed");
