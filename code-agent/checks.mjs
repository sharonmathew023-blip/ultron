// Only fixed executables and argument lists are available to Code.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export class CodeError extends Error {}
export function requireCode(ok, message) {
  if (!ok) throw new CodeError(message);
}

export function clean(text) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

async function program(name) {
  if (name === "node") return process.execPath;
  requireCode(["git", "deno"].includes(name), "Unsupported check.");
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name + (process.platform === "win32" ? ".exe" : ""));
    try { await access(file, constants.X_OK); return file; } catch {}
  }
  throw new CodeError("Install " + name + " and add it to PATH before starting Code.");
}

async function run(name, argv, cwd, signal, stdin = "") {
  const exe = await program(name);
  signal?.throwIfAborted();
  const env = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    TEMP: tmpdir(), TMP: tmpdir(), LANG: "C", NO_COLOR: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
    DENO_NO_UPDATE_CHECK: "1", DENO_NO_PACKAGE_JSON: "1", DENO_DIR: path.join(cwd, ".deno-cache"),
  };
  return new Promise((resolve, reject) => {
    const proc = execFile(exe, argv, {
      cwd, signal, env, shell: false, windowsHide: true, killSignal: "SIGKILL",
      timeout: name === "deno" ? 20000 : 6000, maxBuffer: name === "deno" ? 65536 : 512000,
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error && (error.killed || typeof error.code !== "number")) {
        return reject(new CodeError(name + " could not finish within the time and output limits."));
      }
      resolve({ code: error?.code || 0, stdout, stderr });
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(stdin);
  });
}

export async function gitIndex(root, signal) {
  const opts = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
  const git = args => run("git", [...opts, ...args], root, signal);
  const files = await git(["ls-files", "--cached", "--stage", "-z", "--"]);
  requireCode(!files.code, "Open a local Git project with tracked source files.");
  const branch = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
  const paths = files.stdout.split("\0").filter(row => /^100(644|755) [0-9a-f]+ 0\t/.test(row))
    .map(row => row.slice(row.indexOf("\t") + 1));
  return { paths, branch: clean(branch.stdout.trim()).slice(0, 100) || "detached HEAD" };
}

async function inScratch(callback) {
  const dir = await mkdtemp(path.join(tmpdir(), "ultron-code-"));
  try { return await callback(dir); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

export function makeDiff(changes, signal) {
  return inScratch(async dir => {
    let diff = "";
    for (const { file, before, after } of changes) {
      await writeFile(path.join(dir, "old"), before ?? "");
      await writeFile(path.join(dir, "new"), after ?? "");
      const r = await run("git", ["--no-pager", "diff", "--no-index", "--no-ext-diff",
        "--no-textconv", "--no-color", "--text", "--", "old", "new"], dir, signal);
      const start = r.stdout.indexOf("\n@@ ");
      requireCode(r.code === 1 && start >= 0, "Could not build a complete diff.");
      diff += "--- " + (before === null ? "/dev/null" : "a/" + file) + "\n+++ " +
        (after === null ? "/dev/null" : "b/" + file) + r.stdout.slice(start);
      requireCode(diff.length <= 80000, "Diff too large for review. Use smaller edits.");
    }
    return diff;
  });
}

async function syntax(file, text, signal) {
  if (/\.json$/i.test(file)) {
    try { JSON.parse(text); return { name: file + " · JSON", ok: true }; }
    catch { return { name: file + " · JSON", ok: false, detail: "Invalid JSON" }; }
  }
  if (!/\.[cm]?js$/i.test(file)) return null;
  const check = type => run("node", ["--input-type=" + type, "--check", "-"], tmpdir(), signal, text);
  let checked = await check(/\.mjs$/i.test(file) ? "module" : "commonjs");
  if (checked.code && /\.js$/i.test(file)) checked = await check("module");
  return { name: file + " · syntax", ok: checked.code === 0,
    detail: clean(checked.stderr).split("\n").slice(0, 6).join("\n").slice(0, 900) };
}

export async function runChecks(files, changed, testFile, signal) {
  const results = [];
  for (const file of changed) {
    const result = await syntax(file, files.get(file), signal);
    if (result) results.push(result);
  }
  if (!testFile || results.some(r => !r.ok)) return results;
  requireCode(files.has(testFile), "Choose an indexed test file.");
  const test = await inScratch(async dir => {
    for (const [file, text] of files) {
      signal?.throwIfAborted();
      const dest = path.join(dir, file);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, text, { flag: "wx" });
    }
    // Dynamically import the selected test under the scratch-only read grant.
    await writeFile(path.join(dir, ".runner.ts"), "const file = Deno.args[0];\nawait import(file);\n");
    const r = await run("deno", ["test", "--no-config", "--no-lock", "--no-remote", "--no-npm",
      "--no-check", "--no-prompt", "--deny-import", "--deny-net", "--deny-env", "--deny-sys",
      "--deny-ffi", "--deny-write", "--deny-run", "--allow-read=.", ".runner.ts", "--", "./" + testFile], dir, signal);
    const output = clean(r.stdout + "\n" + r.stderr).replaceAll(dir, "[project]").replaceAll(dir.replaceAll("\\", "/"), "[project]");
    const counted = /\b[1-9]\d* passed\b/.test(output);
    return { name: testFile + " · tests", ok: r.code === 0 && counted,
      detail: (r.code === 0 && !counted ? "No passing tests reported.\n" : "") + output.slice(-2500).trim() };
  });
  return results.concat(test);
}
