"use strict";

// The local pairing token and Google credential have separate destinations.
// Never persist a Code session, draft or transcript in chat storage.
window.createCodeWorkspace = function createCodeWorkspace({ credential, endpoint, readReply }) {
  const el = suffix => document.getElementById("code" + suffix);
  const open = document.getElementById("openCodeBtn");
  const dialog = el("Dialog");
  const local = "http://127.0.0.1:8766/";
  const options = { method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" };
  let token = "", project = null, active = null, reviewing = false;
  const status = message => { el("Status").textContent = message; };

  function controls() {
    const busy = !!active;
    dialog.toggleAttribute("data-busy", busy);
    el("Stop").hidden = !busy;
    for (const id of ["Task", "ReadOnly", "Refresh", "Discard", "Undo", "Copy"]) el(id).disabled = busy;
    el("Connect").hidden = busy;
    el("Pairing").hidden = !busy || !!project;
    if (!busy) el("Digits").textContent = "";
    el("Run").disabled = busy || !el("Task").value.trim();
    el("Run").textContent = project?.diff ? "Continue draft" : "Run task";
    el("Apply").disabled = busy || !project?.canApply;
    el("Apply").hidden = el("Discard").hidden = !reviewing || !project?.diff;
    el("Undo").hidden = !project?.canUndo;
  }

  function selectReview(value) {
    reviewing = value;
    el("Files").hidden = value;
    el("Review").hidden = !value;
    el("FilesTab").setAttribute("aria-pressed", String(!value));
    el("DiffTab").setAttribute("aria-pressed", String(value));
    controls();
  }

  function showFiles() {
    const filter = el("Filter").value.trim().toLowerCase();
    const rows = document.createDocumentFragment();
    for (const path of project?.paths || []) {
      if (!path.toLowerCase().includes(filter)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = path;
      button.title = "Add " + path + " to your task";
      if (project.changed.includes(path)) button.className = "uc-modified";
      rows.append(button);
    }
    el("Paths").replaceChildren(rows.childElementCount ? rows : "No matching files");
  }

  function render(state) {
    project = state;
    dialog.toggleAttribute("data-connected", !!state);
    for (const id of ["Project", "Disconnect", "Desk"]) el(id).hidden = !state;
    el("Setup").hidden = !!state;
    el("Checks").replaceChildren();
    el("Patch").replaceChildren();
    if (!state) {
      el("DiffTab").textContent = "Changes";
      for (const id of ["Project", "Branch", "Paths", "Summary", "Log", "Digits"]) el(id).replaceChildren();
      el("Task").value = el("Filter").value = "";
      el("ReadOnly").checked = false;
      return selectReview(false);
    }
    el("Project").textContent = state.project;
    el("Branch").textContent = state.branch + " · " + state.count + " files" +
      (state.testFile ? " · " + state.testFile : "");
    el("DiffTab").textContent = state.changed.length ? "Changes (" + state.changed.length + ")" : "Changes";
    showFiles();
    for (const check of state.checks) {
      const row = document.createElement(check.detail ? "details" : "div");
      const title = document.createElement(check.detail ? "summary" : "span");
      title.className = check.ok ? "uc-ok" : "uc-fail";
      title.textContent = (check.ok ? "Passed · " : "Failed · ") + check.name;
      row.append(title);
      if (check.detail) {
        const output = document.createElement("pre");
        output.textContent = check.detail;
        row.open = !check.ok;
        row.append(output);
      }
      el("Checks").append(row);
    }
    if (state.diff && !state.checks.length) el("Checks").textContent = "No automatic checks for these files.";
    if (!state.diff) el("Patch").textContent = "No pending changes";
    else {
      const lines = document.createDocumentFragment();
      for (const line of state.diff.split("\n")) {
        const span = document.createElement("span");
        span.className = ({ "+": "uc-add", "-": "uc-remove", "@": "uc-hunk" })[line[0]] || "";
        span.textContent = line + "\n";
        lines.append(span);
      }
      el("Patch").append(lines);
    }
    selectReview(!!(state.diff || state.checks.length));
  }

  function reset(hide = true) {
    active?.abort();
    active = null;
    if (token) {
      fetch(local + "disconnect", {
        ...options, keepalive: true, headers: { Authorization: "Bearer " + token }
      }).catch(() => {});
    }
    token = "";
    if (hide) open.hidden = true;
    if (dialog.open) dialog.close();
    render(null);
    status("Waiting for the local agent");
  }

  function checkSession(signal) {
    signal.throwIfAborted();
    const google = credential();
    if (!google) throw new Error("Sign in again to continue.");
    return google;
  }

  async function agent(action, body, signal) {
    checkSession(signal);
    const headers = { "Content-Type": "application/json" };
    if (action !== "pair") headers.Authorization = "Bearer " + token;
    let response;
    try {
      response = await fetch(local + action, {
        ...options, headers, body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(105000)])
      });
    } catch (error) {
      if (error.name !== "TypeError") throw error;
      throw new Error("Can’t reach Code. Start the agent on this computer and allow local network access.");
    }
    const frame = await response.json();
    checkSession(signal);
    if (response.status === 401) {
      reset(false);
      if (credential()) dialog.showModal();
      status("Local session expired. Connect again.");
      return;
    }
    if (!response.ok) throw new Error(frame.error || "The local request failed.");
    if (action === "pair") token = frame.token;
    render(frame.state);
    return frame;
  }

  async function perform(job) {
    if (active || !credential()) return;
    const controller = new AbortController();
    active = controller;
    controls();
    try {
      await job(controller.signal);
    } catch (error) {
      if (active !== controller) return;
      if (controller.signal.aborted) status(project ? "Stopped. Refresh to check local changes." : "Connection cancelled.");
      else if (error.name === "TimeoutError") status("Request timed out. Check the agent and try again.");
      else status(error.message || "Couldn’t complete this step.");
    } finally {
      if (active === controller) {
        active = null;
        controls();
      }
    }
  }

  async function runTask(signal) {
    el("Log").replaceChildren();
    el("Summary").textContent = "";
    status("Reading the project…");
    let frame = await agent("start", { task: el("Task").value, readOnly: el("ReadOnly").checked }, signal);
    let rejected = 0;
    while (frame?.context && frame.context.round <= 8) {
      status("Thinking · Step " + frame.context.round + " of 8");
      const response = await fetch(endpoint(), {
        ...options,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + checkSession(signal) },
        body: JSON.stringify(frame.context),
        signal: AbortSignal.any([signal, AbortSignal.timeout(65000)])
      });
      const suggestion = await readReply(response);
      checkSession(signal);
      status("Checking the suggestion locally…");
      frame = await agent("step", { revision: frame.state.revision, response: suggestion }, signal);
      if (!frame) return;
      const row = document.createElement("li");
      row.textContent = frame.note ? frame.label + " · " + frame.note : frame.label;
      el("Log").append(row);
      row.scrollIntoView({ block: "nearest" });
      rejected = frame.note ? rejected + 1 : 0;
      if (rejected === 2) return status("Two steps declined. Check Activity and revise the task.");
    }
    if (!frame) return;
    el("Summary").textContent = frame.summary || "Reached the eight-step limit. You can run a follow-up task.";
    el("Summary").scrollIntoView({ block: "nearest" });
    if (project.diff) {
      el("DiffTab").scrollIntoView({ block: "start" });
      status(project.canApply ? "Draft ready for review" : "Checks failed. Ask for a fix before applying.");
    } else status(frame.summary ? "Review complete" : "Step limit reached");
  }

  open.onclick = () => {
    if (!credential()) return;
    dialog.showModal();
    if (project) el("Task").focus();
  };
  el("Copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(el("Command").textContent);
      status("Command copied");
    } catch { status("Select the command and copy it manually."); }
  };
  el("Connect").onclick = () => perform(async signal => {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    el("Digits").textContent = code;
    status("Waiting for terminal approval · 90 seconds");
    el("Digits").scrollIntoView({ block: "nearest" });
    if (!await agent("pair", { code }, signal)) return;
    status("Connected · No changes on disk");
    el("Task").focus();
  });
  el("Refresh").onclick = () => perform(async signal => {
    if (await agent("status", {}, signal)) status("Local session refreshed");
  });
  el("FilesTab").onclick = () => selectReview(false);
  el("DiffTab").onclick = () => selectReview(true);
  el("Filter").oninput = showFiles;
  el("Paths").onclick = event => {
    if (active || event.target.tagName !== "BUTTON") return;
    const input = el("Task");
    input.value = (input.value.trimEnd() + " " + event.target.textContent).trimStart().slice(0, input.maxLength);
    input.focus();
    controls();
  };
  el("Task").oninput = controls;
  el("Task").onkeydown = event => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      el("Run").click();
    }
  };
  el("Run").onclick = () => perform(runTask);
  for (const id of ["Apply", "Undo", "Discard"]) {
    el(id).onclick = () => perform(async signal => {
      const action = id.toLowerCase();
      status(action === "discard" ? "Discarding draft…" : "Review the terminal diff and type " + action + " to confirm.");
      if (!await agent(action, { revision: project.revision }, signal)) return;
      status({ apply: "Changes applied locally", undo: "Restored the previous files", discard: "Draft discarded" }[action]);
    });
  }
  el("Stop").onclick = () => active?.abort();
  el("Close").onclick = () => dialog.close();
  dialog.addEventListener("close", () => { if (!dialog.open) active?.abort(); });
  el("Disconnect").onclick = () => reset(false);
  window.addEventListener("pagehide", () => reset(false));
  return { reset };
};
