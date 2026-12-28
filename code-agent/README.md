# ULTRON Code

Work on a local Git project from the [ULTRON workspace](https://sharonmathew023-blip.github.io/ultron/). Code can search, read files, draft a multi-file fix, check it and show you the diff. Only the configured owner can request AI steps. The local terminal handles pairing and confirms each write.

## Connect a project

Use a trusted computer with Git, Node.js 22 or newer and a Chromium browser. Open a terminal in your ULTRON checkout. To work on ULTRON itself, update a clean checkout on the main branch and start the agent.

```sh
git pull --ff-only
node code-agent/cli.mjs .
```

For another project, replace the dot with its path. On Windows you can run this command from the ULTRON folder in PowerShell.

```powershell
node code-agent/cli.mjs "C:\Projects\my-app"
```

1. Leave the terminal open. Check its folder, branch and eligible file count.
2. On **the same computer**, open the [official site](https://sharonmathew023-blip.github.io/ultron/) and sign in with the configured owner account.
3. Choose **Code** in the top bar and click **Connect to agent**. If the browser asks, allow local network access for this site.
4. Enter the six digits shown in Code in your own terminal within 90 seconds. Only approve a connection you started on the official page.
5. Filter the file list and click a file to add its path to the task. For a first run, check **Read only** and ask "Where does this app decide which model to use?" Run with Ctrl+Enter or Cmd+Enter.

The local listener uses `127.0.0.1:8766`. A browser on another device cannot reach it. The agent accepts one paired tab at a time and checks the exact browser origin and host. Other projects hosted on the same GitHub Pages origin share that origin. Check the full site address before pairing. Never forward this port.

## Review a draft

- Leave **Read only** off to request changes. Existing files must be read before editing. Each replacement must match once. New files need a unique name under an existing folder.
- A task runs for up to eight model steps and can change up to eight files. Each step uses the owner's normal chat quota. A task can stop early on an error or rate limit.
- Review **Activity**, **Changes** and the actual check output. Failed checks block Apply. If a draft exists, enter a follow-up task to revise it. Discard clears the draft.
- Choose **Apply changes** and read the terminal diff. Type `apply` to write to the working tree or press Enter to decline. If the project changed, discard the draft and rerun the task. Run your normal project tests before committing.
- **Undo last apply** shows a reverse diff and requires typing `undo`. It can restore the last batch only if the affected files still match. The Git index stays untouched.
- Stop cancels pending work. An already approved batch can finish writing. Use Refresh to check the local session. Closing the panel keeps a paired session available in this tab.
- Disconnect, reload, sign-out, pairing again, agent exit or 15 minutes of agent inactivity end access to the draft and undo history. Saved files stay on disk. Use Ctrl+C in the terminal to stop the agent.

## Optional test run

Changes to JavaScript and JSON get syntax checks. Other file types need your own checks. To run one dependency-free, tracked JavaScript or TypeScript test on each draft, install Deno 2 on your PATH and select the test at startup.

```sh
node code-agent/cli.mjs "C:\Projects\my-app" --test tests/sum.test.mjs
```

The test path is relative to the chosen folder. Code cannot replace the selected test. Use a test that registers at least one case and imports only local, eligible files. The agent runs it in a temporary copy, with a 20-second limit and restricted Deno permissions. It disables npm, remote imports, network access, subprocesses, environment access and writes. A nonzero exit or no passing test blocks Apply. Read-only tasks never run tests.

Only use trusted projects and tests. A test can execute draft code, read the temporary copy and produce misleading or sensitive output. Deno permissions provide limited isolation. For projects that need a full package install, run the normal suite yourself in a suitable development environment.

## Data and limits

The terminal determines the project root and optional test. The local agent has no general shell, package installation, commit, push or deploy action. Phone controls, GitHub tools, uploaded skills and chat memory are separate from Code.

- The index starts with tracked source and text files in the selected Git folder. It excludes hidden paths, links, many build outputs, common credential names, binary files and files over 384 KiB. Existing untracked files cannot be overwritten. Use a Git subfolder for large projects. The initial index allows 600 files, 12 MiB of source and 20,000 path characters.
- Running a task sends your task, the list of eligible paths, selected snippets, search matches, draft excerpts and check output to the Worker and AI providers. This also applies in read-only mode. Filters cannot catch every secret. Use only projects you have permission to share.
- The pairing token stays in memory and goes only to the local listener. The Worker verifies your Google sign-in and configured owner email for every model request. Code does not add tasks to chat history.
- If the project or test is missing, check `git ls-files` in the chosen folder. If Code is missing, check your owner account, Worker configuration and sign-in. If the agent cannot connect, check the terminal, port and browser site permissions.

## Agent tests

```sh
node --test tests/code-agent.test.mjs
```

Set `ULTRON_TEST_DENO=1` with Deno 2 on PATH to include the real test-runner check.
