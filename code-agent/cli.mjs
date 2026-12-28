import { createInterface } from "node:readline/promises";
import { realpath } from "node:fs/promises";
import { createCodeServer } from "./server.mjs";
import { CodeError, clean } from "./checks.mjs";
import { openWorkspace } from "./workspace.mjs";

const args = process.argv.slice(2);
const folder = args[0] || process.env.ULTRON_WORKSPACE_ROOT;
if (!folder || folder.startsWith("-") || (args.length > 1 && (args.length !== 3 || args[1] !== "--test"))) {
  console.error('Usage: node code-agent/cli.mjs "path/to/git/project" [--test tests/example.test.mjs]');
  process.exit(folder === "--help" ? 0 : 1);
}

async function confirm(kind, value, signal) {
  if (!process.stdin.isTTY) return false;
  const pairing = kind === "pair";
  const cancel = new AbortController();
  const expires = AbortSignal.any([signal, cancel.signal, AbortSignal.timeout(90000)]);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.once("close", () => cancel.abort());
  rl.once("SIGINT", () => cancel.abort());
  try {
    if (pairing) {
      console.log("\nOnly pair with the Code screen you opened on the official ULTRON site.");
      console.log("This lets that tab read eligible project files and share context with AI providers.");
      console.log("Pairing replaces the previous session, including its draft and undo history.");
    } else console.log("\n" + clean(value) + "\n");
    const question = pairing ? "Enter the six digits shown in ULTRON Code: "
      : "Type " + kind + " to confirm the changes above, or press Enter to cancel: ";
    const response = await rl.question(question, { signal: expires });
    return !expires.aborted && response.trim() === (pairing ? value : kind);
  } catch { return false; }
  finally { rl.close(); }
}

try {
  const root = await realpath(folder);
  const testFile = args[2] || "";
  const info = (await openWorkspace(root, { testFile })).state();
  const server = createCodeServer({ root, testFile, confirm, notify: message => console.log(clean(message)) });
  server.on("error", () => {
    console.error("Could not listen on 127.0.0.1:8766. Close the other Code session and retry.");
    process.exitCode = 1;
  });
  server.listen(8766, "127.0.0.1", () => {
    console.log("\nULTRON Code  /  " + clean(root));
    console.log(info.branch + "  ·  " + info.count + " eligible files");
    if (testFile) console.log("Automatic Deno test in a temporary copy  ·  " + info.testFile);
    console.log("Open https://sharonmathew023-blip.github.io/ultron/ on this computer.");
    console.log("Sign in as owner, choose Code and click Connect. Press Ctrl+C to exit.");
  });
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => {
    server.close();
    server.closeAllConnections();
  });
} catch (error) {
  console.error(error instanceof CodeError ? error.message : "Cannot open this folder. Check the path and Git installation.");
  process.exitCode = 1;
}
