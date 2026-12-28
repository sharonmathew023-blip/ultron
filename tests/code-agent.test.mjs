import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openWorkspace, allowedFile } from "../code-agent/workspace.mjs";
import { createCodeServer } from "../code-agent/server.mjs";

const original = "export const sum = (a,b) => a-b;\r\n";
const testCode = 'import {sum} from "./sum.mjs";\nDeno.test("addition", () => { if(sum(3,2)!==5) throw Error("incorrect sum"); });\n';
const edit = (before = "a-b", after = "a+b", file = "sum.mjs") => ({
  action: "edit", changes: [{ path: file, before, after }],
});
const read = (file = "sum.mjs") => ({ action: "read", path: file, start: 1 });
const submit = (p, a) => p.advance(p.state().revision, JSON.stringify(a));
const decide = (p, action, approve = () => true) => p.decide(p.state().revision, action, approve);

async function fixture(t, extra = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "code-test-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...argv) => execFileSync("git", argv, { cwd: root, stdio: "pipe" });
  const file = name => path.join(root, name);
  const put = (name, data) => writeFile(file(name), data);
  const get = (name = "sum.mjs") => readFile(file(name), "utf8");
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  for (const [name, text] of Object.entries({ "sum.mjs": original, "sum.test.mjs": testCode, ...extra })) {
    await put(name, text);
  }
  git("add", ".");
  return { root, file, get, put, git };
}

test("only eligible tracked text is indexed, without hidden, sensitive, oversized or linked files", async t => {
  const { root, file, put } = await fixture(t, {
    ".env": "ignored", "secrets.json": "{}", "values.txt": 'password = "fake-sentinel-value"',
    "binary.md": "hello\0there", "large.txt": "a".repeat(400000), "linked.js": "example",
    "image.png": "ignored", "vendor.js": "ignored",
  });
  await put("notes.txt", "do not send");
  await link(file("linked.js"), file("alias.js"));
  const p = await openWorkspace(root);
  assert.deepEqual(p.state().paths, ["sum.mjs", "sum.test.mjs"]);
  for (const f of ["../sum.js", "a/../sum.js", ".git/config.js", "a\\b.js", "/tmp/a.js",
    "C:/source.js", "nul.js", "dir./test.js", "api-key.txt", "node_modules/a.js", "id_rsa.txt"]) {
    assert.equal(allowedFile(f), false, f);
  }
  await p.start("create notes");
  assert.match((await submit(p, edit("", "new", "notes.txt"))).note, /overwrite/);
  assert.equal(p.state().diff, "");
  await assert.rejects(p.start('password="dummy-password"'), /without credentials/);
});

test("symlink parents cannot create files outside the selected Git directory", async t => {
  const { root, file } = await fixture(t);
  const outside = await mkdtemp(path.join(tmpdir(), "outside-code-test-"));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 3 }));
  await symlink(outside, file("outside"), process.platform === "win32" ? "junction" : "dir");
  const p = await openWorkspace(root);
  await p.start("write a file");
  assert.ok((await submit(p, edit("", "new", "outside/new.md"))).note);
  assert.equal(p.state().canApply, false);
  await assert.rejects(readFile(path.join(outside, "new.md")), { code: "ENOENT" });
});

test("search, read and finish are bounded, and read-only mode rejects tests, edits and unknown actions", async t => {
  const { root } = await fixture(t);
  const p = await openWorkspace(root, { testFile: "sum.test.mjs" });
  const start = await p.start("explain the bug", undefined, true);
  assert.equal(start.context.readOnly, true);
  assert.ok(!JSON.stringify(start.context).includes("a-b"));
  const result = await submit(p, { action: "search", query: "A-B" });
  assert.equal(result.context.history.at(-1).result[0].file, "sum.mjs");
  const selected = await submit(p, read());
  assert.equal(selected.context.history.at(-1).result.text, original.replace("\r\n", "\n"));
  for (const action of [edit(), { action: "test" }, { action: "shell" }, { ...read(), tool: "extra" }]) {
    assert.ok((await submit(p, action)).note);
  }
  const end = await submit(p, { action: "finish", summary: "Subtracts instead of adding." });
  assert.equal(end.context, null);
  assert.equal(end.state.canApply, false);
  await assert.rejects(submit(p, read()), /expired/);
});

test("invalid model output, stale revisions and a cancelled request never change the working tree", async t => {
  const { root, get } = await fixture(t);
  const p = await openWorkspace(root);
  await p.start("fix it");
  const id = p.state().revision;
  assert.ok((await p.advance(id, "wrong format")).note);
  await assert.rejects(p.advance(id, JSON.stringify(read())), /expired/);
  await assert.rejects(p.advance(p.state().revision, JSON.stringify(read()), AbortSignal.abort()), { name: "AbortError" });
  for (let i = 2; i <= 8; i++) {
    const frame = await submit(p, read());
    assert.equal(frame.step, i);
    assert.equal(frame.context === null, i === 8);
  }
  await assert.rejects(submit(p, edit()), /expired/);
  assert.equal(await get(), original);
});

test("exact edits require reading the file first and fail atomically on ambiguous matches", async t => {
  const { root } = await fixture(t);
  const p = await openWorkspace(root);
  await p.start("fix it");
  assert.match((await submit(p, edit())).note, /Read/);
  await submit(p, read());
  assert.match((await submit(p, edit("a", "x"))).note, /exactly once/);
  const bad = edit();
  bad.changes.push({ path: "../sum.mjs", before: "", after: "new" });
  assert.ok((await submit(p, bad)).note);
  assert.equal(p.state().diff, "");
  assert.equal((await submit(p, edit())).state.canApply, true);
  assert.equal((await decide(p, "discard")).diff, "");
});

test("failed JS and JSON checks block apply, and a follow-up task can repair the same draft", async t => {
  const { root, get } = await fixture(t);
  const p = await openWorkspace(root);
  await p.start("draft changes");
  await submit(p, read());
  const change = edit("a-b", "a+");
  change.changes.push({ path: "data.json", before: "", after: "{" });
  const draft = (await submit(p, change)).state;
  assert.deepEqual(draft.checks.map(c => c.ok), [false, false]);
  assert.equal(draft.canApply, false);
  await assert.rejects(decide(p, "apply"), /unavailable/);
  const follow = await p.start("repair it");
  assert.deepEqual(follow.context.changed, ["sum.mjs", "data.json"]);
  await submit(p, read("data.json"));
  const fix = edit("a+", "a+b");
  fix.changes.push({ path: "data.json", before: "{", after: "{}" });
  assert.equal((await submit(p, fix)).state.canApply, true);
  assert.equal(await get(), original);
  await assert.rejects(get("data.json"), { code: "ENOENT" });
});

test("multi-file approval and undo preserve CRLF, existing work and the Git index", async t => {
  const { root, get, put, file, git } = await fixture(t);
  await mkdir(file("src"));
  const local = "// local edit\r\n" + original;
  await put("sum.mjs", local);
  const p = await openWorkspace(root);
  await p.start("add and document");
  await submit(p, read());
  const change = edit();
  change.changes.push({ path: "src/help.md", before: "", after: "Use sum.\n" });
  const draft = (await submit(p, change)).state;
  assert.match(draft.diff, /\+export const sum = \(a,b\) => a\+b;/);
  assert.match(draft.diff, /--- \/dev\/null\n\+\+\+ b\/src\/help.md/);
  await assert.rejects(decide(p, "apply", () => false), /declined/);
  assert.equal(await get(), local);
  await decide(p, "apply", (action, diff) => action === "apply" && diff === draft.diff);
  assert.equal(await get(), local.replace("a-b", "a+b"));
  assert.equal(await get("src/help.md"), "Use sum.\n");
  assert.equal(git("show", ":sum.mjs").toString(), original);
  assert.ok(p.state().canUndo);
  await assert.rejects(p.decide(draft.revision, "undo", () => true), /changed/);
  await assert.rejects(decide(p, "undo", () => false), /declined/);
  await decide(p, "undo", (action, diff) => action === "undo" && diff.includes("+++ /dev/null"));
  assert.equal(await get(), local);
  await assert.rejects(get("src/help.md"), { code: "ENOENT" });
  assert.equal(p.state().canUndo, false);
});

test("changed files, branches and intervening user edits invalidate approval", async t => {
  const { root, get, put, git } = await fixture(t);
  const p = await openWorkspace(root);
  await p.start("fix it");
  await submit(p, read());
  await submit(p, edit());
  git("symbolic-ref", "HEAD", "refs/heads/other");
  await assert.rejects(decide(p, "apply"), /branch changed/);
  git("symbolic-ref", "HEAD", "refs/heads/main");
  await assert.rejects(decide(p, "apply", async () => {
    await put("sum.mjs", "my own fix");
    return true;
  }), /changed/);
  assert.equal(await get(), "my own fix");
  await put("sum.mjs", original);
  await put("sum.test.mjs", testCode + "// updated");
  await assert.rejects(decide(p, "apply"), /changed/);
  assert.equal(await get(), original);
  await put("sum.test.mjs", testCode);
  await decide(p, "apply");
  await put("sum.mjs", "more work");
  await assert.rejects(decide(p, "undo"), /changed/);
  assert.equal(await get(), "more work");
});

test("loopback API checks origin, pairing approval, rotating session tokens and disconnect", async t => {
  const { root } = await fixture(t);
  const confirm = (action, challenge) => action === "pair" && challenge === "012345";
  const server = createCodeServer({ root, confirm });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const origin = "https://sharonmathew023-blip.github.io";
  const post = (route, body = {}, token, site = origin) => fetch(base + route, {
    method: "POST", body: JSON.stringify(body),
    headers: { origin: site, "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
  });
  const pair = () => post("/pair", { code: "012345" }).then(r => r.json());
  assert.equal((await post("/pair", { code: "012345" }, null, "https://example.test")).status, 403);
  assert.equal((await post("/pair", { code: "999999" })).status, 400);
  assert.equal((await post("/status")).status, 401);
  const { token } = await pair();
  assert.ok(token);
  const current = (await pair()).token;
  assert.notEqual(current, token);
  assert.equal((await post("/status", {}, token)).status, 401);
  const frame = await (await post("/start", { task: "explain" }, current)).json();
  assert.ok(frame.state);
  assert.ok(!JSON.stringify(frame).includes(current));
  assert.equal((await post("/run", {}, current)).status, 404);
  assert.equal((await post("/disconnect", {}, current)).status, 200);
  assert.equal((await post("/status", {}, current)).status, 401);
});

test("the selected test cannot be changed by a model action", async t => {
  const { root } = await fixture(t);
  await assert.rejects(openWorkspace(root, { testFile: "../sum.test.mjs" }), /tracked/);
  const p = await openWorkspace(root, { testFile: "sum.test.mjs" });
  await p.start("fix the tests");
  await submit(p, read("sum.test.mjs"));
  assert.match((await submit(p, edit("sum", "invalid", "sum.test.mjs"))).note, /configured test/);
});

test("Deno runs the selected test in a temporary copy and requires a passing test", {
  skip: process.env.ULTRON_TEST_DENO !== "1",
}, async t => {
  const { root, get } = await fixture(t);
  const p = await openWorkspace(root, { testFile: "sum.test.mjs" });
  await p.start("fix addition");
  const before = await submit(p, { action: "test" });
  assert.equal(before.state.checks.at(-1).ok, false);
  assert.match(before.state.checks.at(-1).detail, /incorrect sum/);
  await submit(p, read());
  const draft = (await submit(p, edit())).state;
  assert.equal(draft.checks.length, 2);
  assert.ok(draft.canApply, JSON.stringify(draft.checks));
  assert.match(draft.checks.at(-1).detail, /1 passed/);
  assert.equal(await get(), original);
});
