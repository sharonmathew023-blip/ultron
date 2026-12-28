import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const source = html + "\n" + css;
test("the composer has exactly one real Send button", () => {
  assert.equal((html.match(/id="sendBtn"/g) || []).length, 1);
  assert.match(html, /id="sendBtn"[^>]*aria-label="Send message"/);
  assert.match(html, /getElementById\('sendBtn'\)\.addEventListener\('click', handleSend\)/);
});
test("speech recognition and obsolete microphone controls are absent", () => {
  assert.doesNotMatch(source, /SpeechRecognition|webkitSpeechRecognition|voiceModeBtn|mobileMicBtn|voice-mode-btn|mobile-mic-btn/i);
});
test("no mobile rule or script can hide the Send button", () => {
  assert.doesNotMatch(source, /(?:#sendBtn|\.send-btn)[^{}]*\{[^{}]*display\s*:\s*none/i);
  assert.doesNotMatch(html, /setProperty\(['"]display['"],\s*['"]none['"],\s*['"]important['"]\)/);
  assert.match(css, /#sendBtn\.send-btn\{[^}]*display:inline-flex!important/);
});
test("desktop Enter sends, Shift+Enter inserts a newline, and mobile Enter stays native", () => {
  assert.match(html, /enterkeyhint="enter"/);
  assert.match(html, /const isDesktopPlatform = [^;]+/);
  assert.match(html, /if \(!isDesktopPlatform \|\| !isEnter \|\| e\.isComposing\) return;[\s\S]{0,100}if \(e\.shiftKey\) return;[\s\S]{0,100}e\.preventDefault\(\);[\s\S]{0,50}handleSend\(\);/);
  assert.match(html, /id="sendBtn"[^>]*aria-label="Send message"/);
});


test("large-task failures offer recovery without forced catchphrases", () => {
  assert.ok(html.includes("const accountOrLimitFailure = /\\b401\\b|\\b403\\b|\\b429\\b"));
  assert.ok(html.includes("const actionableInputFailure = /\\b413\\b"));
  assert.ok(html.includes("const isSubstantialTask = prompt.length >= 350"));
  assert.match(html, /else if \(isSubstantialTask\) \{[\s\S]{0,230}split it into smaller steps/);
  assert.doesNotMatch(html, /Ith ennekond|Ninte uddesham/);
  assert.ok(html.includes("conversation too long"));
  assert.ok(html.includes("Send your message again to retry, or open Settings to check the Worker URL"));
  assert.match(html, /e\.timeout = true/);
});


test("chat history and workspace metadata are isolated by Google account", () => {
  assert.match(html, /function getAccountStorageKey\(\)[\s\S]*?encodeURIComponent\(googleAccountEmail\.trim\(\)\.toLowerCase\(\)\)/);
  assert.match(html, /function getThreadDatabaseName\(\)[\s\S]*?openclaude-thread-store:/);
  assert.match(html, /indexedDB\.open\(activeThreadDbName \|\| THREAD_DB_NAME, THREAD_DB_VERSION\)/);
  assert.match(html, /localStorage\.getItem\(activeStorageKey \|\| STORAGE_KEY\)/);
  assert.match(html, /void activateAccountWorkspace\(\)/);
  assert.match(html, /if \(!activeStorageKey\) return/);
  assert.match(html, /old unscoped workspace is deliberately not auto-imported/);
});

test("signing out clears the visible workspace and closes its account database", () => {
  assert.match(html, /activeAccountEmail = '';[\s\S]*?threadDatabase\.close\(\)[\s\S]*?state = structuredClone\(defaultState\)/);
});


test("non-owner accounts never turn ordinary skill-enabled chat into a connected-tool request", () => {
  assert.ok(html.includes("let connectedAppsAvailable = false"));
  assert.ok(html.includes("const toolSession = connectedAppsAvailable && skillTools.includes('github.read')"));
  assert.ok(html.includes("? (String(state.composioSessionId || '').trim() || null)"));
  assert.doesNotMatch(html, /state\.composioSessionId\s*\|\|\s*\(activation\.activeSkills\.length/);
  assert.ok(html.includes("'/account/access'"));
  assert.ok(html.includes('id="appConnectorsSection" style="display:none'));
});

test("connected-app controls are shown only when the Worker confirms owner access", () => {
  assert.ok(html.includes("connectedAppsAvailable = response.ok && data.connectedAppsAvailable === true"));
  assert.ok(html.includes("section.style.display = connectedAppsAvailable ? '' : 'none'"));
  assert.ok(html.includes("if (section) section.style.display = 'none'"));
});

test("shared showToast helper is defined and no undefined toast() calls remain", () => {
  assert.match(html, /function showToast\(message,/);
  assert.match(html, /function showFeedbackThanks\(\)\{showToast\(/);
  assert.doesNotMatch(html, /(^|[^A-Za-z0-9_$.])toast\(/);
  assert.match(html, /showToast\('Reattach the original files, then tap Retry again\.'\)/);
});

test("extractArtifactFromReply does not inject host CSS and UI strings have no double-escaped newlines", () => {
  const fnMatch = html.match(/function extractArtifactFromReply\(markdown\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "expected extractArtifactFromReply in index.html");
  const ctx = {};
  vm.runInNewContext(fnMatch[0], ctx);
  const artifact = ctx.extractArtifactFromReply("```html\n<div>hi</div>\n```\n```css\nbody{color:red}\n```");
  assert.ok(artifact && artifact.code);
  assert.doesNotMatch(artifact.code, /\.slash-command-menu|\.composer-box\{position:relative/);
  assert.match(artifact.code, /<style>\nbody\{color:red\}\n<\/style>/);

  assert.doesNotMatch(html, /\*\*Saved ULTRON memories\*\*\\\\n/);
  assert.doesNotMatch(html, /\*\*Couldn't complete the request\*\*\\\\n/);
  assert.doesNotMatch(html, /I don't know the answer bro\\\\n/);
  assert.doesNotMatch(html, /\*\*Couldn't get a reply\*\*\\\\n/);
});

test("clicking an older artifact pill opens that older artifact instead of state.activeArtifact", () => {
  const formatMatch = html.match(/function formatMarkdown\(markdown\) \{[\s\S]*?return output\.join\('\\n'\);\n\}/)?.[0];
  const renderMatch = html.match(/function renderChat\(\) \{[\s\S]*?scroll\.scrollTop = scroll\.scrollHeight;\n\}/)?.[0];
  const artifactFnsMatch = html.match(/function sanitizeArtifactRecord\(raw[\s\S]*?function openArtifactPane\(targetArtifact\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(formatMatch && renderMatch && artifactFnsMatch, "expected formatMarkdown, renderChat, and artifact helpers");

  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      dataset: {},
      children: [],
      listeners: {},
      classList: {
        items: new Set(),
        add(c) { this.items.add(c); },
        remove(c) { this.items.delete(c); },
        contains(c) { return this.items.has(c); },
      },
      set innerHTML(v) { this._innerHTML = v; if (!v) this.children = []; },
      get innerHTML() { return this._innerHTML || ""; },
      appendChild(c) { this.children.push(c); return c; },
      append(...items) { this.children.push(...items); },
      setAttribute() {},
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    return el;
  };
  const elements = {
    chatContainer: makeEl("div"),
    workingChatName: makeEl("span"),
    chatScroll: makeEl("div"),
    artifactPane: makeEl("aside"),
    artifactTitle: makeEl("strong"),
    artifactFrame: makeEl("iframe"),
    artifactCode: makeEl("pre"),
  };
  const olderArtifact = { id: "art-old", title: "Older Chart", code: "<div>Older Chart</div>" };
  const newerArtifact = { id: "art-new", title: "Newer Table", code: "<div>Newer Table</div>" };
  const ctx = {
    activeRequest: null,
    defaultState: { activeArtifact: newerArtifact },
    state: {
      activeThreadId: "t-1",
      artifacts: { "art-old": olderArtifact, "art-new": newerArtifact },
      activeArtifact: newerArtifact,
      threads: [{
        id: "t-1",
        title: "Artifacts",
        messages: [
          { role: "user", content: "Make chart" },
          { role: "assistant", content: "First artifact", hasArtifact: true, artifactId: "art-old", artifact: olderArtifact },
          { role: "user", content: "Make table" },
          { role: "assistant", content: "Second artifact", hasArtifact: true, artifactId: "art-new", artifact: newerArtifact },
        ],
      }],
    },
    highlightCodeBlocks: () => {},
    document: {
      createElement: makeEl,
      getElementById: (id) => elements[id] || null,
    },
  };
  vm.runInNewContext(formatMatch + "\n" + artifactFnsMatch + "\n" + renderMatch, ctx);
  ctx.renderChat();

  const pills = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.className === "artifact-pill") pills.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(elements.chatContainer);

  assert.equal(pills.length, 2, "expected two artifact pills in chat");
  assert.equal(pills[0].dataset.artifactId, "art-old");
  assert.match(pills[0].textContent, /Older Chart/);
  assert.equal(pills[1].dataset.artifactId, "art-new");
  assert.match(pills[1].textContent, /Newer Table/);

  pills[0].listeners.click[0]();
  assert.equal(elements.artifactTitle.textContent, "Older Chart");
  assert.equal(elements.artifactFrame.srcdoc, "<div>Older Chart</div>");
  assert.equal(elements.artifactCode.textContent, "<div>Older Chart</div>");
  assert.equal(ctx.state.activeArtifact.id, "art-old");
});

test("formatMarkdown preserves special $-replacement tokens inside inline code spans", () => {
  const formatMatch = html.match(/function formatMarkdown\(markdown\) \{[\s\S]*?return output\.join\('\\n'\);\n\}/)?.[0];
  assert.ok(formatMatch, "expected formatMarkdown in index.html");
  const ctx = {};
  vm.runInNewContext(formatMatch, ctx);
  const rendered = ctx.formatMarkdown("Use `$&`, `$$`, `$'`, and `$1` safely.");
  assert.match(rendered, /<code>\$&amp;<\/code>/);
  assert.match(rendered, /<code>\$\$<\/code>/);
  assert.match(rendered, /<code>\$&#39;<\/code>/);
  assert.match(rendered, /<code>\$1<\/code>/);
  assert.doesNotMatch(rendered, /OPENCLAUDECODE\d+TOKEN/);

  const formatted = ctx.formatMarkdown("# Title\n\n- **$&** and [link](https://example.com/?q=$&)\n\n```js\nconst x = '$&';\n```");
  assert.match(formatted, /<h1>Title<\/h1>/);
  assert.match(formatted, /<li><strong>\$&amp;<\/strong>/);
  assert.match(formatted, /<a href="https:\/\/example\.com\/\?q=\$&amp;"/);
  assert.match(formatted, /<code class="language-js" data-language="js">const x = &#39;\$&amp;&#39;;<\/code>/);
});

test("account switch and sign-out clear previous-account memory, timers, attachments, and ignore stale async replies", async () => {
  const accountSnippet = html.match(/let accountSessionEpoch = 0;[\s\S]*?(?=\nfunction saveState\(\))/)?.[0];
  const signOutSnippet = html.match(/document\.getElementById\('googleSignOutBtn'\)\.addEventListener\('click', async \(\) => \{[\s\S]*?showGoogleLogin\('You have signed out\.'\);\n\}\);/)?.[0];
  assert.ok(accountSnippet && signOutSnippet, "expected account runtime and sign-out snippets in index.html");

  const signOutListeners = [];
  let resolveStaleMemory = null;
  let memoryMode = "stale-slow";
  let conversationPutCount = 0;
  let attachmentPreviewRendered = 0;
  let clearedTimers = 0;
  let deviceDisconnects = 0;
  let activeTimerId = 0;
  const timers = new Map();
  const store = new Map();
  const abortController = new AbortController();

  const ctx = {
    URL, URLSearchParams, AbortSignal, TextEncoder,
    structuredClone,
    console,
    crypto: { randomUUID: () => "uuid-1" },
    setTimeout: (fn) => {
      const id = ++activeTimerId;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      if (id && timers.delete(id)) clearedTimers++;
    },
    location: { protocol: "https:", hostname: "sharonmathew023-blip.github.io", origin: "https://sharonmathew023-blip.github.io", hash: "" },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    sessionStorage: { removeItem: () => {} },
    document: {
      getElementById: (id) => {
        if (id === "googleSignOutBtn") {
          return { addEventListener: (_, fn) => signOutListeners.push(fn) };
        }
        return { style: {}, textContent: "" };
      },
    },
    STORAGE_KEY: "openclaude_worker_v3",
    THREAD_DB_VERSION: 1,
    activeStorageKey: "openclaude_worker_v3:a@example.com",
    activeAccountEmail: "a@example.com",
    activeThreadDbName: "openclaude-thread-store:a%40example.com",
    threadDatabase: { close: () => {} },
    threadStorageReady: false,
    threadSaveTimer: null,
    threadWriteQueue: Promise.resolve(),
    googleCredential: "tok-a",
    googleAccountEmail: "a@example.com",
    googleAccountName: "Alice",
    connectedAppsAvailable: true,
    activeRequest: abortController,
    lastReplyModel: "gemini-test",
    selectedAttachments: [{ name: "secret.txt", kind: "text", content: "private-a" }],
    defaultState: { workerUrl: "https://openclaude-api.sharonmathew023.workers.dev/chat/completions", systemPrompt: "You are ULTRON.", threads: [] },
    state: { workerUrl: "https://openclaude-api.sharonmathew023.workers.dev/chat/completions", systemPrompt: "You are ULTRON.", threads: [{ id: "t-a", title: "A", messages: [] }] },
    getAccountStorageKey: () => (ctx.googleAccountEmail ? "openclaude_worker_v3:" + encodeURIComponent(ctx.googleAccountEmail.trim().toLowerCase()) : null),
    getThreadDatabaseName: () => (ctx.googleAccountEmail ? "openclaude-thread-store:" + encodeURIComponent(ctx.googleAccountEmail.trim().toLowerCase()) : ""),
    getGoogleCredential: () => ctx.googleCredential,
    normalizeWorkerUrl: (v) => v,
    readStoredState: () => structuredClone(ctx.defaultState),
    initializeThreadStorage: async () => {},
    flushThreadSave: () => {},
    restoreWorkspacePreferences: () => {},
    renderSidebar: () => {},
    renderChat: () => {},
    renderAttachmentPreview: () => { attachmentPreviewRendered++; },
    showToast: () => {},
    showGoogleLogin: () => {},
    disconnectDeviceAgent: () => { deviceDisconnects++; },
    window: { google: { accounts: { id: { disableAutoSelect: () => {} } } } },
    fetch: async (url, init = {}) => {
      if (String(url).endsWith("/memory") && (!init.method || init.method === "GET")) {
        if (memoryMode === "stale-slow") {
          return await new Promise((resolve) => { resolveStaleMemory = resolve; });
        }
        if (memoryMode === "fail-b") {
          return new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 });
        }
      }
      if (String(url).endsWith("/conversations") && init.method === "PUT") {
        conversationPutCount++;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };

  vm.runInNewContext(
    accountSnippet + "\n" + signOutSnippet + "\nthis.__stateProbe = () => ({ userMemoryFacts, memoryLoadedForAccount, accountSessionEpoch });",
    ctx
  );

  // Schedule a pending cloud archive sync and start an in-flight memory load for Account A.
  ctx.scheduleCloudArchiveSync();
  assert.equal(timers.size, 1);
  const pendingLoadA = ctx.loadCloudMemory();

  // Switch to Account B where GET /memory fails.
  memoryMode = "fail-b";
  ctx.googleAccountEmail = "b@example.com";
  ctx.googleCredential = "tok-b";
  await ctx.activateAccountWorkspace();
  await new Promise((r) => setTimeout(r, 10));

  // Resolve Account A's stale memory response AFTER Account B became active.
  resolveStaleMemory(new Response(JSON.stringify({ memory: { facts: [{ text: "Alice secret preference" }] } }), { status: 200 }));
  await pendingLoadA;

  assert.equal(abortController.signal.aborted, true, "previous account activeRequest must be aborted on account switch");
  assert.equal(ctx.selectedAttachments.length, 0, "selected attachments must clear on account switch");
  assert.ok(attachmentPreviewRendered >= 1);
  assert.ok(clearedTimers >= 1, "pending archive sync timer must be cancelled on account switch");
  assert.equal(conversationPutCount, 0, "cancelled previous-account archive timer must not fire");
  assert.deepEqual([...ctx.__stateProbe().userMemoryFacts], [], "failed memory fetch for Account B must stay empty and ignore stale Account A response");
  assert.equal(ctx.__stateProbe().memoryLoadedForAccount, "");

  // Sign out cleanly clears transient state and cancels timers too.
  ctx.scheduleCloudArchiveSync();
  ctx.selectedAttachments.push({ name: "b.txt", kind: "text", content: "b" });
  await signOutListeners[0]();
  assert.equal(ctx.selectedAttachments.length, 0);
  assert.equal(ctx.activeAccountEmail, "");
  assert.equal(timers.size, 0);
  assert.ok(deviceDisconnects >= 1, "sign-out must clear the phone agent token");
});

function browserFunction(name) {
  const source = html.match(new RegExp("(?:async )?function " + name + "\\([^\\n]*?\\) \\{[\\s\\S]*?\\n\\}"))?.[0];
  assert.ok(source, name + " exists");
  return source;
}

test("cloud backup keeps newest chats, excludes locked chats and respects Unicode byte limits", () => {
  const state = { threads: Array.from({ length: 55 }, (_, i) => ({
    id: "t" + i, messages: [{ role: "user", content: "message" }]
  })) };
  state.threads[0].locked = true;
  const ctx = { state, TextEncoder };
  vm.runInNewContext(browserFunction("makeCloudArchive"), ctx);
  let backup = ctx.makeCloudArchive();
  assert.equal(backup.threads.length, 40);
  assert.equal(backup.threads[0].id, "t1");
  assert.equal(backup.threads.at(-1).id, "t40");
  state.threads[1].messages = Array.from({ length: 130 }, (_, i) =>
    ({ role: "assistant", content: i + " " + "മ".repeat(16000) }));
  backup = ctx.makeCloudArchive();
  assert.ok(Buffer.byteLength(JSON.stringify(backup)) <= 119100);
  assert.match(backup.threads[0].messages.at(-1).content, /^129 /);
  assert.equal(state.threads[1].messages.length, 130);
});

test("cloud restore merges missing records without deleting recent local conversations", async () => {
  const state = { activeThreadId: "t0", threads: Array.from({ length: 45 }, (_, i) => ({ id: "t" + i })) };
  const ctx = {
    state, accountSessionEpoch: 1, activeAccountEmail: "fake@example.test", googleAccountEmail: "fake@example.test",
    getGoogleCredential: () => "fake", archiveSyncPending: false, threadStorageReady: false,
    cloudStoreRequest: async () => ({ conversations: { threads: [{ id: "t0" }, { id: "remote" }] } }),
    writeWorkspaceMetadata: () => {}, renderSidebar: () => {}, renderChat: () => {}
  };
  vm.runInNewContext(browserFunction("restoreCloudArchive"), ctx);
  await ctx.restoreCloudArchive();
  assert.equal(state.threads.length, 46);
  assert.equal(state.threads[0].id, "t0");
  assert.equal(state.threads.at(-1).id, "remote");
  assert.equal(state.activeThreadId, "t0");
  assert.equal(ctx.archiveRestorePending, false);
});

test("regeneration preserves the original image, later turns and any pending draft", () => {
  const thread = { messages: [{ role: "user", content: "original" }, { imagePrompt: "new sketch" }, { content: "later" }] };
  const input = { value: "my draft" };
  let sends = 0;
  const ctx = { activeRequest: null, currentThread: () => thread, selectedAttachments: [],
    document: { getElementById: () => input }, updateComposerAction() {}, showToast() {}, handleSend() { sends++; } };
  vm.runInNewContext(browserFunction("regenerateChatImage"), ctx);
  ctx.regenerateChatImage(1);
  assert.equal(input.value, "my draft");
  assert.equal(sends, 0);
  input.value = "";
  ctx.regenerateChatImage(1);
  assert.equal(input.value, "new sketch");
  assert.equal(sends, 1);
  assert.equal(thread.messages.length, 3);
  assert.equal(thread.messages.at(-1).content, "later");
});

test("the mode control synchronizes Research, accessibility state and the prompt", () => {
  const modes = ["chat", "research", "create"].map(mode => ({
    dataset: { mode }, classList: { toggle() {} }, setAttribute(k,v) { this[k] = v; }
  }));
  const prompt = {};
  const ctx = {
    document: { querySelectorAll: () => modes, getElementById: id => id === "webSearchToggle" ? modes[1] : prompt }
  };
  vm.runInNewContext(browserFunction("setComposerMode"), ctx);
  for (const mode of ["research", "create", "chat", "invalid"]) {
    ctx.setComposerMode(mode);
    assert.equal(ctx.webSearchEnabled, mode === "research");
    assert.equal(modes.filter(button => button["aria-pressed"] === "true").length, 1);
    assert.equal(ctx.currentComposerMode, mode === "invalid" ? "chat" : mode);
    assert.equal(/research/i.test(prompt.placeholder), mode === "research");
  }
});

test("reference photos fit within 511 pixels without stretching or upscaling", async () => {
  for (const [w, h, width, height] of [[1024,512,511,256], [512,512,511,511], [400,800,256,511], [12,23,12,23]]) {
    class Image {
      set src(value) { this.naturalWidth = w; this.naturalHeight = h; this.onload(); }
    }
    const canvas = { getContext: () => ({ drawImage() {} }), toDataURL: () => "resized" };
    const ctx = { Image, document: { createElement: () => canvas } };
    vm.runInNewContext(browserFunction("resizeImageDataUrlForEdit"), ctx);
    assert.equal(await ctx.resizeImageDataUrlForEdit("test"), "resized");
    assert.deepEqual([canvas.width, canvas.height], [width, height]);
  }
});

function uploadContext() {
  const messages = [], button = { setAttribute() {}, removeAttribute() {} };
  const ctx = { messages, accountSessionEpoch: 1, selectedAttachments: [],
    document: { getElementById: () => button },
    showToast: message => messages.push(message), renderAttachmentPreview() {}, updateComposerAction() {} };
  vm.runInNewContext(browserFunction("addAttachments"), ctx);
  return ctx;
}

test("16 MB total, source file support, truncation notice and failed read recovery", async () => {
  const ctx = uploadContext();
  const limit = 16 * 1024 * 1024;
  const file = { name: "demo.tsx", type: "", size: limit, slice: () => ({ text: async () => "a".repeat(120001) }) };
  const target = { files: [file, { ...file, size: 1 }] };
  await ctx.addAttachments({ target });
  assert.equal(ctx.selectedAttachments.length, 1);
  assert.equal(ctx.selectedAttachments[0].content.length, 120000);
  assert.equal(ctx.selectedAttachments[0].truncated, true);
  assert.match(ctx.messages[0], /16 MB/);
  assert.match(ctx.messages[0], /120,000/);
  assert.equal(target.disabled, false);
  ctx.selectedAttachments = [];
  target.files = [{ ...file, slice: () => { throw new Error("read failed"); } }];
  await ctx.addAttachments({ target });
  assert.equal(target.disabled, false);
  assert.match(ctx.messages.at(-1), /could not be read/);
});

test("an asynchronous attachment read cannot move a file to another account or draft", async () => {
  for (const changeAccount of [true, false]) {
    const ctx = uploadContext();
    let release;
    const file = { name: "example.mjs", type: "", size: 20, slice: () => ({ text: () => new Promise(r => { release = r; }) }) };
    const target = { files: [file] };
    const adding = ctx.addAttachments({ target });
    assert.ok(target.disabled);
    if (changeAccount) ctx.accountSessionEpoch++;
    ctx.selectedAttachments = [];
    release("private file");
    await adding;
    assert.equal(ctx.selectedAttachments.length, 0);
    assert.deepEqual(ctx.messages, []);
  }
});
