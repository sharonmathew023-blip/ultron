import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

function createFakeDom({ innerWidth = 390, innerHeight = 844 } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  let activeElement = null;

  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...names) { names.forEach((n) => this.set.add(n)); }
    remove(...names) { names.forEach((n) => this.set.delete(n)); }
    toggle(name, force) {
      if (force === undefined) {
        if (this.set.has(name)) { this.set.delete(name); return false; }
        this.set.add(name); return true;
      }
      if (force) this.set.add(name); else this.set.delete(name);
      return Boolean(force);
    }
    contains(name) { return this.set.has(name); }
  }

  class FakeElement {
    constructor(tagName = "div", id = "") {
      this.tagName = String(tagName).toUpperCase();
      this.id = id;
      this._className = "";
      this.classList = new FakeClassList(this);
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this._textContent = "";
      this._innerHTML = "";
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.type = "text";
      this.placeholder = "";
      this.maxLength = 524288;
      this.tabIndex = -1;
      this.pointerCaptureId = null;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this._rect = { left: 16, top: 100, right: 260, bottom: 140, width: 244, height: 40 };
    }
    set className(val) {
      this._className = String(val || "");
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get className() {
      return [...this.classList.set].join(" ");
    }
    get childNodes() {
      return this.children;
    }
    set innerHTML(val) {
      this._innerHTML = String(val || "");
      this.children = [];
      // Parse simple static structures used in context menu & project toggle & modal
      if (this._innerHTML.includes('class="ctx-label"')) {
        const label = new FakeElement("span");
        label.className = "ctx-label";
        this.children.push(label);
        label.parentNode = this;
      }
      if (this._innerHTML.includes('class="project-group-name"')) {
        const nameEl = new FakeElement("span");
        nameEl.className = "project-group-name";
        const countEl = new FakeElement("span");
        countEl.className = "project-group-count";
        this.children.push(nameEl, countEl);
        nameEl.parentNode = this;
        countEl.parentNode = this;
      }
      if (this._innerHTML.includes('class="settings-save-btn unlock-chat-btn"')) {
        const btn = new FakeElement("button");
        btn.className = "settings-save-btn unlock-chat-btn";
        btn.textContent = "Unlock chat";
        this.children.push(btn);
        btn.parentNode = this;
      }
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set textContent(val) {
      this._textContent = String(val ?? "");
    }
    get textContent() {
      if (this.children.length) {
        return this._textContent + this.children.map((c) => c.textContent).join("");
      }
      return this._textContent;
    }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...items) {
      items.forEach((item) => this.appendChild(item));
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    setPointerCapture(pointerId) { this.pointerCaptureId = pointerId; }
    hasPointerCapture(pointerId) { return this.pointerCaptureId === pointerId; }
    releasePointerCapture(pointerId) {
      if (this.pointerCaptureId === pointerId) this.pointerCaptureId = null;
    }
    listenerCount(type) {
      return (this.listeners.get(type) || []).length;
    }
    matches(selector) {
      return selector.split(",").map((s) => s.trim()).some((part) => {
        if (part.startsWith("#")) return this.id === part.slice(1);
        if (part.startsWith(".")) return this.classList.contains(part.slice(1));
        if (part === "[data-thread-id]") return typeof this.dataset.threadId === "string" && this.dataset.threadId.length > 0;
        if (part === '[role="menuitem"]') return this.getAttribute("role") === "menuitem";
        if (part === '[data-submenu="project"]') return this.dataset.submenu === "project";
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    focus() {
      activeElement = this;
    }
    select() {}
    getBoundingClientRect() {
      if (this.id === "chatContextMenu") {
        const itemCount = Math.max(2, this.children.length);
        return { left: 0, top: 0, width: 260, height: itemCount * 46 + 16, right: 260, bottom: itemCount * 46 + 16 };
      }
      return this._rect;
    }
    dispatchEvent(evt) {
      evt.target ||= this;
      evt.preventDefault ||= () => { evt.defaultPrevented = true; };
      evt.stopPropagation ||= () => { evt.propagationStopped = true; };
      let cur = this;
      while (cur) {
        evt.currentTarget = cur;
        for (const fn of (cur.listeners.get(evt.type) || [])) {
          fn.call(cur, evt);
        }
        if (evt.propagationStopped) break;
        cur = cur.parentNode;
      }
      if (!evt.propagationStopped) {
        for (const fn of (docListeners.get(evt.type) || [])) {
          fn.call(document, evt);
        }
      }
      return !evt.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: "click", bubbles: true });
    }
  }

  const byId = new Map();
  const makeById = (id, tag = "div") => {
    const el = new FakeElement(tag, id);
    byId.set(id, el);
    return el;
  };

  const sidebar = makeById("sidebar", "aside");
  const drawerScroll = new FakeElement("div");
  drawerScroll.className = "drawer-scroll";
  sidebar.appendChild(drawerScroll);

  const pinnedSection = makeById("pinnedSection", "section");
  const pinnedThreadList = makeById("pinnedThreadList", "div");
  pinnedSection.appendChild(pinnedThreadList);

  const projectsSection = makeById("projectsSection", "section");
  const projectsList = makeById("projectsList", "div");
  projectsSection.appendChild(projectsList);

  const threadList = makeById("threadList", "div");
  const archivedSection = makeById("archivedSection", "section");
  const archivedToggleBtn = makeById("archivedToggleBtn", "button");
  const archivedCount = makeById("archivedCount", "span");
  const archivedThreadList = makeById("archivedThreadList", "div");
  archivedSection.append(archivedToggleBtn, archivedThreadList);
  drawerScroll.append(pinnedSection, projectsSection, threadList, archivedSection);

  const drawerBackdrop = makeById("drawerBackdrop", "div");
  const chatContextMenu = makeById("chatContextMenu", "div");
  chatContextMenu.hidden = true;
  const body = new FakeElement("body");
  const mainView = new FakeElement("main");
  mainView.appendChild(chatContextMenu);
  const chatOptionsMenu = makeById("chatOptionsMenu", "div");
  chatOptionsMenu.hidden = true;

  const chatActionModal = makeById("chatActionModal", "div");
  chatActionModal.hidden = true;
  const chatActionModalTitle = makeById("chatActionModalTitle", "h3");
  const chatActionModalDesc = makeById("chatActionModalDesc", "p");
  const chatActionModalForm = makeById("chatActionModalForm", "form");
  const chatActionInputWrap = makeById("chatActionInputWrap", "div");
  const chatActionModalInput = makeById("chatActionModalInput", "input");
  const chatActionTogglePwdBtn = makeById("chatActionTogglePwdBtn", "button");
  const chatActionModalError = makeById("chatActionModalError", "p");
  const chatActionCancelBtn = makeById("chatActionCancelBtn", "button");
  const chatActionConfirmBtn = makeById("chatActionConfirmBtn", "button");
  const chatActionModalCloseBtn = makeById("chatActionModalCloseBtn", "button");
  chatActionInputWrap.append(chatActionModalInput, chatActionTogglePwdBtn);
  chatActionModalForm.append(chatActionInputWrap, chatActionModalError, chatActionCancelBtn, chatActionConfirmBtn);
  chatActionModal.append(chatActionModalTitle, chatActionModalDesc, chatActionModalCloseBtn, chatActionModalForm);

  makeById("chatContainer", "div");
  makeById("workingChatName", "span");
  makeById("chatScroll", "div");
  makeById("settingsModal", "div");
  makeById("artifactPane", "aside");
  makeById("promptInput", "textarea");
  makeById("engineStatus", "span");

  const document = {
    body,
    get activeElement() { return activeElement; },
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => (sel === ".drawer-scroll" ? drawerScroll : null),
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: (evt) => {
      evt.preventDefault ||= () => { evt.defaultPrevented = true; };
      evt.stopPropagation ||= () => { evt.propagationStopped = true; };
      for (const fn of (docListeners.get(evt.type) || [])) {
        fn.call(document, evt);
      }
    },
    docListenerCount: (type) => (docListeners.get(type) || []).length,
  };

  const windowObj = {
    innerWidth,
    innerHeight,
    visualViewport: { width: innerWidth, height: innerHeight, offsetLeft: 0, offsetTop: 0 },
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    winListenerCount: (type) => (winListeners.get(type) || []).length,
  };

  return { document, window: windowObj, byId, drawerScroll };
}

function createHarness(options = {}) {
  const dom = createFakeDom(options);
  let nowMs = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const storage = new Map();
  const toasts = [];
  let saves = 0;

  const sidebarBlock = html.match(/const LONG_PRESS_MS = 500;[\s\S]*?(?=\nfunction retryFailedMessage)/)?.[0];
  const renderChatBlock = html.match(/function renderChat\(\) \{[\s\S]*?scroll\.scrollTop = scroll\.scrollHeight;\n\}/)?.[0];
  const readStoredBlock = html.match(/function readStoredState\(\) \{[\s\S]*?(?=\n\/\/ Conversation state is loaded)/)?.[0];
  const createThreadBlock = html.match(/function createNewThread\(\) \{[\s\S]*?(?=\nfunction animateNewConversation)/)?.[0];
  const closeDrawerBlock = html.match(/function closeDrawer\(\) \{[\s\S]*?\n\}/)?.[0];
  const escapeHandlerBlock = html.match(/document\.addEventListener\('keydown', e => \{\n\s*if \(e\.key === 'Escape'\) \{[\s\S]*?artifactPane[\s\S]*?\n\}\);/)?.[0];

  assert.ok(sidebarBlock && renderChatBlock && readStoredBlock && createThreadBlock && closeDrawerBlock && escapeHandlerBlock,
    "expected sidebar, renderChat, readStoredState, createNewThread, closeDrawer, and Escape handler in index.html");

  const defaultState = {
    theme: "dark",
    activeThreadId: "t-1",
    filter: "all",
    search: "",
    workerUrl: "https://openclaude-api.sharonmathew023.workers.dev/chat/completions",
    projects: [],
    artifacts: { "art-default-welcome": { id: "art-default-welcome", title: "Welcome", code: "<div>ok</div>" } },
    activeArtifact: { id: "art-default-welcome", title: "Welcome", code: "<div>ok</div>" },
    threads: [
      { id: "t-1", title: "First chat", starred: false, messages: [{ role: "user", content: "Hello" }] },
      { id: "t-2", title: "Second chat", starred: true, messages: [{ role: "user", content: "World" }] },
    ],
  };

  const ctx = {
    Date: {
      now: () => nowMs,
    },
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Uint8Array,
    TextEncoder,
    crypto: globalThis.crypto,
    structuredClone,
    navigator: { vibrate: () => true },
    setTimeout: (fn, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + delay });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    requestAnimationFrame: (fn) => fn(),
    document: dom.document,
    window: dom.window,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    STORAGE_KEY: "openclaude_worker_v3",
    THREAD_DB_VERSION: 1,
    activeStorageKey: "openclaude_worker_v3:test@example.com",
    DEFAULT_WELCOME_ARTIFACT: defaultState.artifacts["art-default-welcome"],
    normalizeWorkerUrl: (u) => u,
    sanitizeArtifactRecord: (a) => a,
    activeRequest: null,
    highlightCodeBlocks: () => {},
    resolveMessageArtifact: () => null,
    formatMarkdown: (s) => `<p>${s}</p>`,
    drawerBackdrop: dom.byId.get("drawerBackdrop"),
    defaultState,
    state: structuredClone(defaultState),
    saveState: () => {
      saves++;
      storage.set("openclaude_worker_v3:test@example.com", JSON.stringify(ctx.state));
    },
    closeChatMenu: () => {
      const m = dom.byId.get("chatOptionsMenu");
      if (m) m.hidden = true;
    },
    showToast: (msg) => { toasts.push(msg); },
    animateNewConversation: () => {},
  };

  vm.runInNewContext(
    [
      sidebarBlock,
      renderChatBlock,
      readStoredBlock,
      createThreadBlock,
      closeDrawerBlock,
      escapeHandlerBlock,
      "this.__probe = () => ({ state, saves, toasts });",
    ].join("\n"),
    ctx
  );

  const advanceTime = async (ms) => {
    const target = nowMs + ms;
    while (true) {
      let nextId = null;
      let earliest = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.runAt <= target && entry.runAt < earliest) {
          earliest = entry.runAt;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = timers.get(nextId);
      timers.delete(nextId);
      nowMs = entry.runAt;
      entry.fn();
      await Promise.resolve();
    }
    nowMs = target;
  };

  const realSetTimeout = globalThis.setTimeout;
  const flushAsync = async (predicate) => {
    for (let i = 0; i < 60; i++) {
      await new Promise((resolve) => realSetTimeout(resolve, 10));
      if (!predicate || predicate()) return;
    }
  };
  return { ctx, dom, advanceTime, flushAsync, toasts, storage, getSaves: () => saves };
}

test("context menu markup and styles match design specification", () => {
  assert.equal((html.match(/id="chatContextMenu"/g) || []).length, 1);
  assert.equal((html.match(/id="chatActionModal"/g) || []).length, 1);
  assert.match(html, /\.chat-context-menu\{[^}]*background:#232324[^}]*border-radius:22px/);
  assert.match(html, /\.chat-context-menu-item\.is-danger\{color:#f04438\}/);
  assert.match(html, /touch-action:pan-y/);
  assert.match(html, /-webkit-touch-callout:none/);
});

test("menu displays all six actions in exact order with outline icons and submenu indicator", () => {
  const { ctx, dom } = createHarness();
  ctx.renderSidebar();

  const thread = ctx.state.threads[0];
  ctx.openSidebarThreadMenu(thread, 40, 120);

  const menu = dom.byId.get("chatContextMenu");
  assert.equal(menu.hidden, false);
  const items = menu.children;
  assert.equal(items.length, 6);

  const labels = items.map((el) => el.querySelector(".ctx-label").textContent);
  assert.deepEqual(labels, [
    "Pin",
    "Rename",
    "Add to project",
    "Archive",
    "Lock chat",
    "Delete",
  ]);
  assert.equal(items[2].dataset.submenu, "project");
  assert.match(items[2].innerHTML, /ctx-chevron/);
  assert.equal(items[5].classList.contains("is-danger"), true);
  items.forEach((el) => assert.match(el.innerHTML, /<svg\b/));
});

test("mobile long-press opens menu at 500ms, prevents accidental open/tap, and cancels on finger move", async () => {
  const { ctx, dom, advanceTime } = createHarness();
  ctx.renderSidebar();

  const list = dom.byId.get("threadList");
  const secondRow = list.children[1];
  assert.equal(secondRow.dataset.threadId, "t-2");

  // 1. Movement > 10px before 500ms cancels long-press
  secondRow.dispatchEvent({ type: "pointerdown", pointerId: 1, pointerType: "touch", button: 0, clientX: 60, clientY: 120 });
  secondRow.dispatchEvent({ type: "pointermove", pointerId: 1, pointerType: "touch", clientX: 60, clientY: 136 });
  await advanceTime(550);
  assert.equal(dom.byId.get("chatContextMenu").hidden, true, "moving finger > 10px must cancel long press");

  // 2. Normal tap opens the conversation without opening the menu
  secondRow.dispatchEvent({ type: "pointerdown", pointerId: 2, pointerType: "touch", button: 0, clientX: 60, clientY: 120 });
  await advanceTime(150);
  secondRow.dispatchEvent({ type: "pointerup", pointerId: 2, pointerType: "touch", clientX: 60, clientY: 120 });
  secondRow.dispatchEvent({ type: "click", bubbles: true });
  assert.equal(ctx.state.activeThreadId, "t-2");
  assert.equal(dom.byId.get("chatContextMenu").hidden, true);

  // 3. Long press for 500ms on first row opens menu and suppresses release click + accidental menu click
  const firstRow = dom.byId.get("threadList").children[0];
  firstRow.dispatchEvent({ type: "pointerdown", pointerId: 3, pointerType: "touch", button: 0, clientX: 50, clientY: 110 });
  assert.equal(firstRow.hasPointerCapture(3), true, "the chat row must capture the active pointer");
  await advanceTime(490);
  assert.equal(dom.byId.get("chatContextMenu").hidden, true, "must not fire before 500ms");
  await advanceTime(15);

  const menu = dom.byId.get("chatContextMenu");
  assert.equal(menu.hidden, false, "menu opens at 500ms");
  assert.equal(menu.parentNode, dom.document.body, "context menu must be portaled to body above sidebar stacking layers");

  // Immediate release click on menu item (simulating finger lift over menu) must be ignored
  menu.children[0].click();
  assert.equal(ctx.state.threads[0].pinned || false, false, "finger lift must not trigger menu item");

  // Release may be retargeted to the newly opened menu. It must end the gesture,
  // suppress only the synthetic release click, and allow the next intentional action.
  menu.dispatchEvent({ type: "pointerup", pointerId: 3, pointerType: "touch", clientX: 50, clientY: 110 });
  assert.equal(firstRow.hasPointerCapture(3), false, "pointer capture must be released after pointerup");
  menu.children[0].click();
  assert.equal(ctx.state.threads[0].pinned || false, false, "release click must not activate a menu action");
  firstRow.dispatchEvent({ type: "click", bubbles: true });
  assert.equal(ctx.state.activeThreadId, "t-2", "long-press release must not switch active chat");
  assert.equal(menu.hidden, false, "long-press release must not dismiss newly opened menu");

  await advanceTime(0);
  menu.children[0].click();
  assert.equal(ctx.state.threads[0].pinned, true, "the next intentional menu tap must work normally");

  // Native contextmenu firing after long-press must preventDefault and not break menu
  const nativeCtxEvt = { type: "contextmenu", bubbles: true, clientX: 50, clientY: 110 };
  firstRow.dispatchEvent(nativeCtxEvt);
  assert.equal(nativeCtxEvt.defaultPrevented, true);
  assert.equal(menu.hidden, false);

  // After release settles, outside click dismisses the menu
  await advanceTime(500);
  dom.document.dispatchEvent({ type: "click", target: dom.byId.get("chatContainer") });
  assert.equal(menu.hidden, true);
});

test("desktop right-click opens context menu, clamps to viewport bounds, and Escape closes menu only", () => {
  const { ctx, dom } = createHarness({ innerWidth: 360, innerHeight: 600 });
  dom.byId.get("sidebar").classList.add("open");
  ctx.renderSidebar();

  const row = dom.byId.get("threadList").children[0];
  const evt = { type: "contextmenu", bubbles: true, clientX: 355, clientY: 590 };
  row.dispatchEvent(evt);
  assert.equal(evt.defaultPrevented, true);

  const menu = dom.byId.get("chatContextMenu");
  assert.equal(menu.hidden, false);
  const left = Number.parseInt(menu.style.left, 10);
  const top = Number.parseInt(menu.style.top, 10);
  assert.ok(left >= 12 && left + 260 <= 360 - 12, `expected clamped left (${left}) within viewport`);
  assert.ok(top >= 12 && top + (6 * 46 + 16) <= 600 - 12, `expected clamped top (${top}) within viewport`);

  // Escape closes context menu without closing sidebar
  dom.document.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(menu.hidden, true);
  assert.equal(dom.byId.get("sidebar").classList.contains("open"), true);
});

test("all six context menu actions work end-to-end and persist metadata", async () => {
  const { ctx, dom, advanceTime, flushAsync, storage } = createHarness();
  ctx.renderSidebar();
  const thread = ctx.state.threads[0];

  // 1. Pin & Unpin (and pinned row supports context menu)
  ctx.openSidebarThreadMenu(thread, 30, 100);
  dom.byId.get("chatContextMenu").children[0].click();
  assert.equal(thread.pinned, true);
  assert.equal(dom.byId.get("pinnedSection").hidden, false);
  assert.equal(dom.byId.get("pinnedThreadList").children.length, 1);

  // Open menu from pinned row -> item 0 says Unpin
  dom.byId.get("pinnedThreadList").children[0].dispatchEvent({ type: "contextmenu", bubbles: true, clientX: 30, clientY: 90 });
  assert.equal(dom.byId.get("chatContextMenu").children[0].querySelector(".ctx-label").textContent, "Unpin");
  dom.byId.get("chatContextMenu").children[0].click();
  assert.equal(thread.pinned, false);
  assert.equal(dom.byId.get("pinnedSection").hidden, true);

  // 2. Rename
  ctx.openSidebarThreadMenu(thread, 30, 100);
  dom.byId.get("chatContextMenu").children[1].click();
  assert.equal(dom.byId.get("chatActionModal").classList.contains("open"), true);
  dom.byId.get("chatActionModalInput").value = "   ";
  await dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  assert.equal(dom.byId.get("chatActionModalError").hidden, false);
  dom.byId.get("chatActionModalInput").value = "Roadmap Q4";
  await dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await advanceTime(0);
  assert.equal(thread.title, "Roadmap Q4");
  assert.equal(dom.byId.get("workingChatName").textContent, "Roadmap Q4");

  // 3. Add to project (create new project + assign + remove)
  ctx.openSidebarThreadMenu(thread, 30, 100);
  dom.byId.get("chatContextMenu").children[2].click();
  const menu = dom.byId.get("chatContextMenu");
  assert.equal(menu.dataset.view, "projects");
  menu.children[menu.children.length - 1].click(); // New project
  dom.byId.get("chatActionModalInput").value = "ULTRON Core";
  await dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await advanceTime(0);
  assert.equal(ctx.state.projects.length, 1);
  assert.equal(thread.projectId, ctx.state.projects[0].id);
  assert.equal(dom.byId.get("projectsSection").hidden, false);

  // Reopen Add to project submenu -> shows existing project + Remove from project
  ctx.openSidebarThreadMenu(thread, 30, 100);
  menu.children[2].click();
  const projectLabels = menu.children.filter((c) => c.classList?.contains("chat-context-menu-item")).map((c) => c.querySelector(".ctx-label").textContent);
  assert.ok(projectLabels.includes("ULTRON Core"));
  assert.ok(projectLabels.includes("Remove from project"));

  // 4. Archive & Unarchive
  ctx.openSidebarThreadMenu(thread, 30, 100);
  menu.children[3].click();
  assert.equal(thread.archived, true);
  assert.equal(ctx.state.activeThreadId, "t-2", "archiving active thread switches to next non-archived thread");
  assert.equal(dom.byId.get("archivedSection").hidden, false);
  assert.equal(dom.byId.get("archivedCount").textContent, "1");
  assert.equal(dom.byId.get("threadList").children.length, 1);

  // Expand archived list and restore via inline restore button
  dom.byId.get("archivedToggleBtn").click();
  assert.equal(dom.byId.get("archivedThreadList").hidden, false);
  const restoreBtn = dom.byId.get("archivedThreadList").children[0].querySelector(".archive-restore-btn");
  assert.ok(restoreBtn, "archived item has inline restore button");
  restoreBtn.click();
  assert.equal(thread.archived, false);
  assert.equal(dom.byId.get("archivedSection").hidden, true);
  assert.equal(dom.byId.get("threadList").children.length, 2);

  // 5. Lock chat & Unlock chat (hashed password + legacy lockPassword compatibility)
  ctx.selectThread(thread.id);
  ctx.openSidebarThreadMenu(thread, 30, 100);
  menu.children[4].click();
  dom.byId.get("chatActionModalInput").value = "s3cr3t";
  dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await flushAsync(() => thread.locked === true);
  assert.equal(thread.locked, true);
  assert.ok(thread.lockHash && thread.lockSalt);
  assert.equal(thread.lockPassword, undefined, "plaintext password must not be stored");
  assert.match(dom.byId.get("chatContainer").innerHTML, /Chat locked/);

  // Wrong password shows error and keeps locked
  ctx.openSidebarThreadMenu(thread, 30, 100);
  assert.equal(menu.children[4].querySelector(".ctx-label").textContent, "Unlock chat");
  menu.children[4].click();
  dom.byId.get("chatActionModalInput").value = "wrong";
  dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await flushAsync(() => dom.byId.get("chatActionModalError").hidden === false);
  assert.equal(thread.locked, true);
  assert.equal(dom.byId.get("chatActionModalError").hidden, false);

  // Correct password unlocks
  dom.byId.get("chatActionModalInput").value = "s3cr3t";
  dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await flushAsync(() => thread.locked === false);
  assert.equal(thread.locked, false);

  // Legacy lockPassword backward compatibility
  const second = ctx.state.threads[1];
  second.locked = true;
  second.lockPassword = "legacy-pass";
  ctx.openSidebarThreadMenu(second, 30, 100);
  menu.children[4].click();
  dom.byId.get("chatActionModalInput").value = "legacy-pass";
  dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await flushAsync(() => second.locked === false);
  assert.equal(second.locked, false);
  assert.equal(second.lockPassword, undefined);

  // 6. Delete (with confirmation)
  ctx.openSidebarThreadMenu(thread, 30, 100);
  menu.children[5].click();
  assert.equal(dom.byId.get("chatActionConfirmBtn").classList.contains("danger"), true);
  dom.byId.get("chatActionModalForm").dispatchEvent({ type: "submit" });
  await flushAsync(() => !ctx.state.threads.some((t) => t.id === thread.id));
  assert.equal(ctx.state.threads.some((t) => t.id === thread.id), false);
  assert.equal(ctx.state.activeThreadId, "t-2");

  // Persistence round-trip via readStoredState preserves projects & thread metadata
  assert.ok(storage.get("openclaude_worker_v3:test@example.com"));
  const restored = ctx.readStoredState();
  assert.equal(restored.projects.length, 1);
  assert.equal(restored.projects[0].name, "ULTRON Core");
});

test("repeated renderSidebar calls do not leak or duplicate event listeners", () => {
  const { ctx, dom } = createHarness();
  for (let i = 0; i < 20; i++) ctx.renderSidebar();

  assert.equal(dom.drawerScroll.listenerCount("pointerdown"), 1);
  assert.equal(dom.drawerScroll.listenerCount("contextmenu"), 1);
  assert.equal(dom.drawerScroll.listenerCount("click"), 1);
  assert.equal(dom.document.docListenerCount("pointerdown"), 1);
  assert.equal(dom.document.docListenerCount("keydown"), 1);
  assert.equal(dom.window.winListenerCount("resize"), 1);
});
