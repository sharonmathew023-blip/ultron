import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => fs.readFileSync(new URL(path, root), "utf8");
const html = read("index.html");
const widgetSource = html.slice(html.indexOf("// Native Android widget links"), html.indexOf("document.getElementById('providerBadge').textContent = 'Worker';", html.indexOf("// Native Android widget links")));
assert.ok(widgetSource.length > 100, "widget integration present");

function environment(overrides = {}) {
  const calls = [];
  const events = {};
  const prompt = { value: "", focus() { calls.push(["focus"]); } };
  const location = { hash: "#widget=research", pathname: "/ultron/", search: "" };
  const history = { state: null, replaceState(state, title, path) { calls.push(["replace", path]); location.hash = ""; } };
  const context = vm.createContext({
    window: { addEventListener(name, fn) { events[name] = fn; } },
    document: { getElementById(name) { return name === "promptInput" ? prompt : null; } },
    location, history, accountSessionEpoch: 4, activeStorageKey: "account-scoped", activeAccountEmail: "fake@example.test",
    googleAccountEmail: "fake@example.test", getGoogleCredential: () => "fake-session",
    activeRequest: null, selectedAttachments: [],
    currentThread: () => ({ messages: [{ content: "existing" }] }),
    createNewThread: () => calls.push(["new"]),
    refreshConnectedAppAccess: (epoch) => calls.push(["refresh", epoch]),
    setComposerMode: (mode) => calls.push(["mode", mode]),
    showToast: (msg) => calls.push(["toast", msg]),
    ...overrides
  });
  vm.runInContext(widgetSource, context);
  return { context, calls, events, prompt, location };
}

test("widget URL accepts only the three literal modes", () => {
  const { context } = environment();
  for (const mode of ["chat", "research", "create"]) assert.equal(context.widgetLaunchMode(`#widget=${mode}`), mode);
  for (const hash of ["", "#chat=x", "#widget=delete", "#widget=chat&prompt=hello", "#widget=javascript:alert(1)", "#widget=research%26token=secret", "#widget=chat\n", "#widget=CHAT"]) {
    assert.equal(context.widgetLaunchMode(hash), null, hash);
  }
});

test("launch waits for account workspace then selects mode and consumes only its hash", () => {
  const { context, calls, location } = environment();
  assert.equal(context.consumeWidgetLaunch(), false);
  assert.deepEqual(calls, []);
  assert.equal(location.hash, "#widget=research");
  context.onWidgetWorkspaceActivated(4);
  assert.deepEqual(calls, [["replace", "/ultron/"], ["new"], ["mode", "research"], ["focus"], ["refresh", 4]]);
  assert.equal(location.hash, "");
  assert.equal(context.consumeWidgetLaunch(), false);
});

test("hash navigation works in an already activated browser and reuses an empty conversation", () => {
  const { context, calls, events, location } = environment({ currentThread: () => ({ messages: [] }) });
  location.hash = "";
  context.onWidgetWorkspaceActivated(4);
  location.hash = "#widget=create";
  events.hashchange();
  assert.deepEqual(calls, [["refresh", 4], ["replace", "/ultron/"], ["mode", "create"], ["focus"]]);
});

test("signed out or mismatched account never consumes a link", () => {
  for (const overrides of [{ getGoogleCredential: () => null }, { googleAccountEmail: "other@example.test" }, { activeStorageKey: null }]) {
    const { context, calls, location } = environment(overrides);
    context.onWidgetWorkspaceActivated(4);
    assert.deepEqual(calls, [["refresh", 4]]);
    assert.equal(location.hash, "#widget=research");
  }
});

test("drafts, attachments and in-flight requests are not redirected", () => {
  for (const blocker of ["draft", "attachment", "request"]) {
    const { context, calls, location, prompt } = environment();
    if (blocker === "draft") prompt.value = "don't lose my draft";
    if (blocker === "attachment") context.selectedAttachments = [{}];
    if (blocker === "request") context.activeRequest = {};
    context.onWidgetWorkspaceActivated(4);
    assert.deepEqual(calls.map(([type]) => type), ["replace", "toast", "refresh"]);
    assert.equal(location.hash, "");
    if (blocker === "draft") assert.equal(prompt.value, "don't lose my draft");
  }
});

test("public native companion has no permissions or exported receiver, and uses fixed HTTPS intents", () => {
  const manifest = read("android-widget/src/main/AndroidManifest.xml");
  const links = read("android-widget/src/main/java/com/bysharon/ultronwidget/UltronLinks.java");
  const provider = read("android-widget/src/main/java/com/bysharon/ultronwidget/UltronWidgetProvider.java");
  assert.doesNotMatch(manifest, /<uses-permission\b/);
  assert.match(manifest, /<receiver[^>]+android:exported="false"/s);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(links, /https:\/\/sharonmathew023-blip\.github\.io\/ultron\//);
  assert.match(provider, /Intent\.ACTION_VIEW/);
  assert.match(provider, /PendingIntent\.FLAG_IMMUTABLE/);
  assert.doesNotMatch(provider, /getIntent\(|getStringExtra\(|WebView|HttpURLConnection|token|Authorization/i);
  assert.doesNotMatch(widgetSource, /handleSend\(|fetch\(|cloudStoreRequest\(|sendMessage\(/);
});
