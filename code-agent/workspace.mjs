import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { CodeError, requireCode, gitIndex, makeDiff, runChecks } from "./checks.mjs";

const MAX_FILE = 384 * 1024;
const MAX_STEPS = 8;
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const blocked = /(?:^|[._ -])(?:node_modules|vendor|dist|build|cache|coverage|target|env|private|secrets?|passwd|passwords?|tokens?|keys?|credentials?|id_rsa|service[-_]?account|keystore|certs?|package-lock)(?:[._ -]|$)/i;
const risky = /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|gsk_|sk-(?:proj-)?|AIza|xox[baprs]-)[a-z0-9_-]{20,}|(?:password|api[_-]?key|access[_-]?token|client[_-]?secret|authorization)["']?\s*[:=]\s*["'][^"'\n]{8,}["']|:\/\/[^/\s@:]+:[^/\s@]+@/i;
const invalidText = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const shape = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const safe = text => typeof text === "string" && !invalidText.test(text) && !risky.test(text) && text.isWellFormed();
const lf = text => text.replaceAll("\r\n", "\n");

export function allowedFile(file) {
  return typeof file === "string" && file.length <= 200 &&
    /\.(?:[cm]?[jt]sx?|py|html?|css|scss|md|json|vue|svelte|rs|go|rb|java|cpp|c|h|php|kt|swift|sql|txt|ya?ml|toml)$/i.test(file) &&
    !/\.min\./i.test(file) && !risky.test(file) &&
    file.split("/").every(part => /^[a-z0-9_][a-z0-9._ ()-]{0,89}$/i.test(part)
      && !/[. ]$/.test(part) && !reserved.test(part) && !blocked.test(part));
}

// The CLI selects the root. Refuse links, non-text files and any missing parent.
async function inspect(root, file) {
  requireCode(allowedFile(file), "Choose a permitted source path.");
  requireCode(await realpath(root) === root, "Project folder changed. Restart Code.");
  let dest = root;
  const parts = file.split("/");
  for (const name of parts.slice(0, -1)) {
    dest = path.join(dest, name);
    requireCode((await lstat(dest)).isDirectory() && await realpath(dest) === dest, "Use a real project folder.");
  }
  dest = path.join(dest, parts.at(-1));
  let stat;
  try { stat = await lstat(dest); }
  catch (error) {
    if (error.code === "ENOENT") return { dest, text: null, mode: 0o600 };
    throw error;
  }
  requireCode(stat.isFile() && stat.nlink === 1 && stat.size <= MAX_FILE &&
    await realpath(dest) === dest, "Only small, regular text files are available.");
  const handle = await open(dest, "r");
  try {
    const now = await handle.stat();
    requireCode(now.dev === stat.dev && now.ino === stat.ino && now.nlink === 1 && now.size <= MAX_FILE,
      "The workspace changed. Please refresh.");
    const buf = await handle.readFile();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    requireCode(buf.length <= MAX_FILE && safe(text), "File excluded by the workspace filter.");
    return { dest, text, mode: stat.mode & 0o777 };
  } finally { await handle.close(); }
}

async function indexProject(root, signal, created) {
  const { paths, branch } = await gitIndex(root, signal);
  const files = new Map();
  let bytes = 0, chars = 0;
  for (const file of new Set([...paths, ...created.keys()])) {
    signal?.throwIfAborted();
    if (!allowedFile(file)) continue;
    let text;
    try { ({ text } = await inspect(root, file)); } catch { continue; }
    if (text === null || (created.has(file) && created.get(file) !== text && !paths.includes(file))) continue;
    bytes += Buffer.byteLength(text);
    chars += file.length + 1;
    requireCode(files.size < 600 && bytes <= 12 * 1024 * 1024 && chars <= 20000,
      "Project too large. Start Code in a smaller Git subfolder.");
    files.set(file, text);
  }
  requireCode(files.size, "No eligible files. Start Code in a Git folder with tracked source files.");
  return { files, branch };
}

async function unchanged(root, file, expected) {
  const current = await inspect(root, file);
  requireCode(current.text === expected, file + " changed on disk. Review the project again.");
  return current;
}

async function writeOne(root, { file, before, after }) {
  const { dest, mode } = await unchanged(root, file, before);
  if (after === null) return unlink(dest); // undo only
  if (before === null) {
    const handle = await open(dest, "wx", mode);
    try { await handle.writeFile(after); }
    catch (error) { await handle.close(); await unlink(dest); throw error; }
    finally { await handle.close(); }
    return;
  }
  const temp = path.join(path.dirname(dest), ".ultron-" + randomUUID());
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(after); await handle.chmod(mode); }
    finally { await handle.close(); }
    await unchanged(root, file, before);
    await rename(temp, dest);
  } finally { await unlink(temp).catch(() => {}); }
}

const reverse = ({ file, before, after }) => ({ file, before: after, after: before });

async function writeSet(root, changes) {
  for (const c of changes) await unchanged(root, c.file, c.before);
  const applied = [];
  try {
    for (const c of changes) {
      await writeOne(root, c);
      applied.push(c);
    }
  } catch (error) {
    let failed = false;
    for (const c of applied.reverse()) {
      try { await writeOne(root, reverse(c)); } catch { failed = true; }
    }
    if (failed) throw new CodeError("Rollback was incomplete. Check your working tree before continuing.");
    throw error;
  }
}

function read(files, action, viewed) {
  const { path: file, start } = action;
  requireCode(shape(action, ["action", "path", "start"]) && files.has(file) &&
    Number.isInteger(start) && start >= 1, "Use an indexed file and a positive line number.");
  const lines = lf(files.get(file)).split("\n");
  requireCode(start <= lines.length, "Past end of file.");
  viewed.add(file);
  return { file, start, totalLines: lines.length, text: lines.slice(start - 1, start + 119).join("\n").slice(0, 9000) };
}

function search(files, action) {
  requireCode(shape(action, ["action", "query"]) && safe(action.query) &&
    action.query.trim() && action.query.length <= 150, "Use a short literal query.");
  const matches = [], needle = action.query.toLowerCase();
  for (const [file, text] of files) {
    if (!text.toLowerCase().includes(needle)) continue;
    let line = 0;
    for (const row of text.split("\n")) {
      line++;
      const pos = row.toLowerCase().indexOf(needle);
      if (pos < 0) continue;
      matches.push({ file, line, text: row.slice(Math.max(0, pos - 90), pos + 160) });
      if (matches.length === 16) return matches;
    }
  }
  return matches;
}

async function edit(root, files, viewed, action, testFile) {
  requireCode(shape(action, ["action", "changes"]) && Array.isArray(action.changes) &&
    action.changes.length && action.changes.length <= 8, "Use 1 to 8 exact edits.");
  const next = new Map(files);
  for (const c of action.changes) {
    requireCode(shape(c, ["path", "before", "after"]) && allowedFile(c.path) &&
      c.path !== testFile && safe(c.before) && safe(c.after) && c.before !== c.after,
      "Use a permitted source file, a safe match and replacement. Do not edit the configured test.");
    const file = c.path, before = lf(c.before);
    let text = lf(c.after);
    if (next.has(file)) {
      requireCode(viewed.has(file), "Read " + file + " before editing it.");
      const old = next.get(file), input = lf(old), i = input.indexOf(before);
      requireCode((before || !input) && i >= 0 && i === input.lastIndexOf(before),
        "Match in " + file + " must occur exactly once. Read the current draft.");
      text = input.slice(0, i) + text + input.slice(i + before.length);
      if (old.includes("\r\n")) {
        requireCode(!old.replaceAll("\r\n", "").includes("\n"), "Mixed line endings are unsupported.");
        text = text.replaceAll("\n", "\r\n");
      }
    } else {
      requireCode(!before && !Array.from(next.keys()).some(f => f.toLowerCase() === file.toLowerCase()),
        "For a new file, use an empty before and a unique name.");
      requireCode((await inspect(root, file)).text === null, "Cannot overwrite a file outside the index.");
    }
    requireCode(text.trim() && safe(text) && Buffer.byteLength(text) <= MAX_FILE,
      "Empty, oversized, binary or sensitive replacement refused.");
    next.set(file, text);
  }
  return next;
}

export async function openWorkspace(folder, { testFile = "", signal } = {}) {
  const root = await realpath(folder);
  requireCode(root !== path.parse(root).root && (await lstat(root)).isDirectory(), "Choose a project directory.");
  const created = new Map();
  let { files: base, branch } = await indexProject(root, signal, created);
  testFile = testFile.replaceAll("\\", "/");
  requireCode(!testFile || (base.has(testFile) && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(testFile)),
    "The selected JS or TS test must be tracked and inside this project.");
  let files = new Map(base), changes = [], diff = "", checks = [], checkpoint = null;
  let revision = randomUUID(), viewed = new Set(), history = [], step = 0, task = "", readOnly = false;
  function state() {
    return {
      project: path.basename(root), branch, count: files.size, paths: [...files.keys()], testFile, revision,
      diff, changed: changes.map(c => c.file), checks, canUndo: !!checkpoint && !diff,
      canApply: !!diff && checks.every(c => c.ok),
    };
  }

  function context() {
    const last = [];
    let size = 0;
    for (const item of history.slice().reverse()) {
      size += JSON.stringify(item).length;
      if (size > 38000) break;
      last.unshift(item);
    }
    return { task, readOnly, round: step + 1, files: [...files.keys()], testFile, history: last, changed: changes.map(c => c.file) };
  }

  async function start(prompt, signal, reviewOnly = false) {
    requireCode(typeof reviewOnly === "boolean" && safe(prompt) && prompt.trim() &&
      prompt.length <= 4000, "Use a short task without credentials.");
    if (!diff) {
      const fresh = await indexProject(root, signal, created);
      requireCode(!testFile || fresh.files.has(testFile), "The selected test is missing.");
      branch = fresh.branch;
      base = fresh.files;
      files = new Map(base);
      viewed = new Set();
      history = [];
    }
    task = prompt.trim();
    readOnly = reviewOnly;
    step = 0;
    revision = randomUUID();
    return { state: state(), context: context() };
  }

  async function advance(id, response, signal) {
    requireCode(id === revision && task && step < MAX_STEPS, "This step expired. Start another task.");
    requireCode(typeof response === "string" && response.length <= 48000, "Code reply too large.");
    signal?.throwIfAborted();
    let action = null, result, label, summary = "";
    try {
      try { action = JSON.parse(response.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, "")); } catch {}
      switch (action?.action) {
        case "read":
          result = read(files, action, viewed);
          label = "Read " + action.path + " from line " + action.start;
          break;
        case "search":
          result = search(files, action);
          label = "Searched for “" + action.query + "” · " + result.length + " matches";
          break;
        case "edit": {
          requireCode(!readOnly, "This task is read only.");
          const next = await edit(root, files, viewed, action, testFile);
          const patch = [];
          for (const [file, after] of next) {
            const before = base.get(file) ?? null;
            if (before !== after) patch.push({ file, before, after });
          }
          requireCode(patch.length <= 8, "At most 8 changed files in a draft.");
          const nextDiff = patch.length ? await makeDiff(patch, signal) : "";
          const results = await runChecks(next, patch.map(c => c.file), testFile, signal);
          signal?.throwIfAborted();
          files = next;
          diff = nextDiff;
          changes = patch;
          checks = results;
          result = { diff: diff.slice(-8000), checks, stagedInMemory: true };
          label = "Drafted changes to " + patch.length + " file" + (patch.length === 1 ? "" : "s");
          break;
        }
        case "test":
          requireCode(!readOnly && shape(action, ["action"]) && testFile, "No test enabled for this task.");
          checks = await runChecks(files, changes.map(c => c.file), testFile, signal);
          result = { checks };
          label = "Ran " + testFile;
          break;
        case "finish":
          requireCode(shape(action, ["action", "summary"]) && safe(action.summary) &&
            action.summary.trim() && action.summary.length <= 3000, "Provide a short summary.");
          summary = action.summary.trim();
          label = "Finished review";
          break;
        default: throw new CodeError("Invalid reply. Send one JSON action from the allowed list.");
      }
    } catch (error) {
      signal?.throwIfAborted();
      label = "Action declined";
      result = { error: error instanceof CodeError ? error.message : "File or folder unavailable." };
    }
    step++;
    revision = randomUUID();
    if (!summary) history.push({ action: label, result });
    history = history.slice(-12);
    const done = !!summary || step === MAX_STEPS;
    if (done) task = "";
    return { state: state(), label, note: result?.error || "", summary, step, context: done ? null : context() };
  }

  function clearDraft() {
    files = new Map(base);
    changes = [];
    diff = "";
    checks = [];
    viewed = new Set();
    history = [];
    task = "";
    revision = randomUUID();
    return state();
  }

  async function decide(id, decision, approve, signal) {
    requireCode(id === revision, "The draft changed. Refresh before reviewing it.");
    if (decision === "discard") return clearDraft();
    const undo = decision === "undo";
    requireCode(undo ? state().canUndo : decision === "apply" && state().canApply, "This change is unavailable.");
    const batch = undo ? checkpoint.map(reverse) : changes;
    const preview = undo ? await makeDiff(batch, signal) : diff;
    requireCode(await approve(decision, preview, signal), "Terminal approval declined or expired.");
    // Recheck the snapshot after the human approval prompt. An editor can
    // change an imported file or the selected test while the diff is open.
    const current = undo ? await gitIndex(root, signal) : await indexProject(root, signal, created);
    requireCode(current.branch === branch, "Git branch changed. Review the project again.");
    if (!undo) {
      requireCode(current.files.size === base.size &&
        [...base].every(([file, text]) => current.files.get(file) === text),
        "The project changed on disk. Discard this draft and run the task again.");
    }
    signal?.throwIfAborted();
    // Do not interrupt a confirmed multi-file commit midway.
    await writeSet(root, batch);
    for (const c of batch) {
      if (c.after === null) { created.delete(c.file); base.delete(c.file); }
      else {
        if (c.before === null || created.has(c.file)) created.set(c.file, c.after);
        base.set(c.file, c.after);
      }
    }
    checkpoint = undo ? null : batch;
    return clearDraft();
  }
  return { state, start, advance, decide };
}
