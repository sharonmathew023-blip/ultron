# ULTRON

A browser-based AI chat app with two modes: **Chat** and **Research**. It includes Google sign-in, streaming responses, conversation history, per-account memory, imported skills, and sandboxed HTML artifact previews.

**Live app:** https://sharonmathew023-blip.github.io/ultron/

**Android home-screen widget:** [native companion setup and build](android-widget/README.md).

## ULTRON Code

The owner can [connect a local Git project](code-agent/README.md), search source files, ask questions, draft changes, inspect checks, apply edits and undo the last batch. From the updated ULTRON folder, run `node code-agent/cli.mjs .` with Node.js 22+ and Git. Open the live site on the same computer and choose **Code**. Pairing and writes require terminal approval.

The Worker applies the [permanent ULTRON voice](ultron_identity.md) by default for all accounts. An optional setting adds extra banter. Neither style grants tool permissions.

## Modes

- **Chat:** everyday questions, writing, coding, and creative work.
- **Research:** Google Search grounding with clickable source links.

The browser sends abstract intelligence tiers. Provider model IDs, API keys, routing, retries, and fallback stay in the Worker.

## Attachments

Chat accepts up to 16 MB of attachments per message. Text and source files include the first 120,000 characters per file. ULTRON marks shortened files in the composer. Use Code to search larger projects. PDFs, source files and screenshots sent for debugging stay in the chat workflow. For image editing, attach one to four images and describe the edit.

## Response timing

Chat allows 55 seconds from request start for the first visible output. Sign-in, retries and provider fallback share that time. After text starts, each new piece of text renews the idle timer so long answers can finish. A Code step has a fixed 55-second limit because the agent needs a complete JSON action. Keep-alive comments during a quiet stream leave these limits unchanged. An interrupted stream reports an error and closes.

## Architecture

| File | Responsibility |
| --- | --- |
| `index.html`, `styles.css` | Responsive browser interface |
| `code-workspace.js`, `code-workspace.css` | Code panel, pairing, task progress and review |
| `code-prompt.js`, `identity.js` | Server-owned coding instructions and shared voice |
| `code-agent/` | Local file index, drafts, checks and terminal approvals |
| `modes.js` | Server-owned Chat and Research prompts |
| `skill-rules.js`, `skill-engine.js`, `builtin-skills.js` | Skill parsing, validation, activation, and UI |
| `worker.js` | Authentication, rate limits, AI routing, streaming, citations, fallback, memory/archive APIs, telemetry, owner-only integrations, device request signing |
| `device-agent/` | Local Node server that runs approved adb actions on a USB phone |
| `device-client.js` | Browser-side device client: token, agent calls, screenshots |
| `device-bridge.js`, `device-registry.js` | Device action rules and result validation |
| `wrangler.toml` | Cloudflare Worker bindings and public configuration |
| `worker.test.mjs`, `tests/` | Worker, security, UI, retry, mode, and device regression tests |

## Run locally

Use Node.js 22+, Git and Python 3.

```bash
python -m http.server 8000
```

Open http://localhost:8000. Google sign-in and AI requests still need the hosted Worker and a valid OAuth client configuration.

Run the complete JavaScript test suite:

```bash
node --check worker.js
node tests/inline-scripts.test.mjs
node tests/skill-engine.test.mjs
node tests/security.test.mjs
node --test worker.test.mjs
node --test tests/composer-regression.test.mjs
node --test tests/chat-context-menu.test.mjs
node --test modes.test.mjs
node --test tests/client-timeout.test.mjs tests/chat-stream.test.mjs
node --test identity.test.mjs
node --check code-workspace.js
node --test tests/code-agent.test.mjs
node --test tests/device-registry.test.mjs
node --test tests/device-bridge.test.mjs
node --test tests/device-agent.test.mjs
node --test tests/device-client.test.mjs
node --test tests/device-contract-parity.test.mjs
node --test tests/tool-registry.test.mjs
node --test tests/policy-engine.test.mjs
node --test tests/tool-policy-security.test.mjs
node --test tests/unified-contract-parity.test.mjs
node --test memory.test.mjs
```

The issue-runner regression test requires Windows PowerShell 5.1. It is run separately from the JavaScript suite and uses a fake Codex command for its process tests; no local GitHub CLI or Codex installation is required:

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File tests/issue-runner.test.ps1
```

## Deploy the Worker

Install Wrangler and authenticate to the Cloudflare account:

```bash
npm install --global wrangler
wrangler login
```

Set secrets. Never put provider credentials in browser code or commit them:

```bash
wrangler secret put GEMINI_API_KEY
wrangler secret put ULTRON_OWNER_EMAIL
wrangler secret put ULTRON_DEVICE_SIGNING_SECRET
wrangler secret put ULTRON_DEVICE_AGENT_VERIFY_SECRET
wrangler secret put COMPOSIO_API_KEY
```

`ULTRON_DEVICE_SIGNING_SECRET` signs each phone action. Use 32 or more random characters. It must never be exposed to the browser: it stays in the Worker and never appears in page code, browser storage, URLs, or logs. Without it, device turns answer `503` and normal chat still works.

Owner-only website reading is disabled until `BROWSE_ALLOWED_HOSTS` is configured in Cloudflare Worker Variables. Set it to a comma-separated list of exact hostnames, for example `docs.example.com,developer.mozilla.org`. The reader permits HTTPS on the standard port only, and every redirect must stay on a listed hostname. Wildcards are not supported.

The `ULTRON_STATE` KV namespace, Workers AI binding, rate-limit bindings, Google OAuth client ID, and default model settings are declared in `wrangler.toml`. Confirm the namespace and rate-limit IDs belong to the target Cloudflare account before deploying.

Deploy from the repository root:

```bash
wrangler deploy
```

For GitHub Pages, configure the repository's Pages source to deploy from `main` and the repository root. A push to `main` updates the live page; the Worker keeps the version it was last deployed with.

## GitHub through Composio MCP

1. Configure the Worker with the owner email and a Composio **Consumer API key** (`ck_...`) in `COMPOSIO_API_KEY`. Keep the key in Worker Secrets. A platform key will fail authentication.
2. Sign in with the owner Google account. Open **Settings → Connections → GitHub → Check status**. If disconnected, select **Connect GitHub** and authorize GitHub MCP (`github_mcp`). Return to ULTRON and check status again.
3. In regular Chat with phone control disconnected, ask “List the branches of sharonmathew023-blip/ultron.” ULTRON allows only reviewed read operations. A status check by itself never opens an authorization link.

## Android device agent

Open ULTRON in a browser on the computer with the USB phone. The local agent runs ADB. The Worker signs actions and verifies results. The agent contacts the Worker to check each signature.

Actions: open an app, take a screenshot, tap one point, swipe between two points. There is no shell action.

### Set up the local agent

Run this on the computer that has the phone on USB.

1. Install Node.js 22+ and the Android platform tools (`adb`), then enable USB debugging on the phone. Confirm that `adb devices` shows the phone as `device`.
2. Set the shared verification secret in the agent environment and start it with a separate random local token. See [the agent setup](device-agent/README.md) for how to keep credentials out of shell history.

```powershell
# PowerShell, after setting the two environment variables
node device-agent/server.js
```

The agent listens on `http://127.0.0.1:8765` only. It answers `GET /health`, `POST /verify`, and `POST /action`, and it refuses another `Host`, another origin, or a wrong token.

3. From another terminal with the same local token, run `node device-agent/smoke.mjs --check`. This checks ADB readiness without running any phone actions. Sign in as the owner, open Settings → Connections → Android phone, paste the local token, and press Connect. The token is kept in browser memory only. It is cleared on disconnect, sign-out, and page close.

### Agent environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `ULTRON_AGENT_TOKEN` | none (required) | Local token shared only with this browser, 32+ characters |
| `ULTRON_DEVICE_AGENT_VERIFY_SECRET` | none (required) | Same verification secret as the Worker, distinct from the local token |
| `ULTRON_AGENT_PORT` | `8765` | Local port |
| `ULTRON_DEVICE_SERIAL` | one unambiguous device | Target one phone, passed as `adb -s` |
| `ULTRON_AGENT_ORIGINS` | `https://sharonmathew023-blip.github.io` | Comma-separated origins allowed to call the agent. Add `http://localhost:8000` to use a local copy of the site. |
| `ADB_PATH` | `adb` | Full path to the adb program |

### Limits and approval

- At most **3 phone actions per turn**.
- **Every action requires two approvals.** After the Worker proof is checked, the browser dialog names the action; the local PowerShell console then requires typing `yes` within 45 seconds before ADB runs.
- Stop cancels a pending question and stops the turn. An action that has already started on the phone may still finish.
- An action is never retried automatically. A timeout is reported as uncertain, because the phone may have run it already.
- Screenshots do not stay only on your computer. They are resized in the browser, then sent to the Cloudflare Worker and to Google Gemini so the model can see the screen. ULTRON does not store them, but they do leave your computer.
- While the phone is connected, device actions replace the connected-app tools for that turn.

### Worker secrets for device tools

| Secret | Required | Meaning |
| --- | --- | --- |
| `ULTRON_DEVICE_SIGNING_SECRET` | yes, for device turns | Signs each action, 32+ characters, Worker only |
| `ULTRON_DEVICE_AGENT_VERIFY_SECRET` | yes, for local device approval | 32+ random characters shared only by the Worker secret and the local agent environment; never put it in the browser |
| `ULTRON_OWNER_EMAIL` | yes, for device turns | Device tools work only for this signed-in Google account |
| `GEMINI_API_KEY` | yes | Model calls |
| `COMPOSIO_API_KEY` | only for connected apps | Connected-app tools |

The Worker signs the complete pending action with `ULTRON_DEVICE_SIGNING_SECRET` (HMAC-SHA256), including its user subject, action ID, arguments, round, and expiry. Before showing browser approval, the browser asks the local agent to verify that proof against the Worker. The local agent authenticates to `/device/verify` using `ULTRON_DEVICE_AGENT_VERIFY_SECRET`; it independently verifies before its PowerShell prompt and again immediately before ADB. Verification failure blocks approval or execution.

Device mode also needs the `DEVICE_REPLAY_GUARD` Durable Object binding declared in `wrangler.toml`. Its storage transaction atomically rejects a repeated signed result across Worker isolates, and expired claims are removed during subsequent claims. Without the binding or if storage fails, device turns fail with `503`; normal chat still works. Each local ADB action also requires typing `yes` in the device-agent PowerShell console.

## Memory and privacy

Code uses a separate in-memory session. Only use projects you can share with the AI providers. See [Code data and limits](code-agent/README.md#data-and-limits).

- Signed-in conversation archives and explicit preference facts are scoped to the verified Google subject ID.
- Use `/memory` to inspect saved preference facts and `/memory search <phrase>` to find relevant notes.
- Explicit new preferences replace simple contradictory preferences; exact duplicates are collapsed server-side.
- Relevant notes are ranked and passed as untrusted user context, never injected as system instructions.
- Use `/forget-memory [phrase]` to remove matching facts. Use `/forget-memory` alone to clear all saved facts.
- Cloud archives are text-only; binary attachments remain local.
- Memory v1 stores explicit low-risk preferences only. It does not infer sensitive traits.
- Cloud sync needs the `ULTRON_STATE` KV binding. Local conversation history remains available if cloud sync fails.

## Security

- The Worker verifies Google ID tokens; browser state is not an authentication boundary.
- Provider keys and owner credentials remain Worker secrets.
- Public chat is rate-limited per account and IP.
- Retry attempts are bounded across the provider chain.
- Imported skills are untrusted and must pass validation.
- Generated HTML runs in a sandboxed preview.
- Owner-only page reading is restricted to exact `BROWSE_ALLOWED_HOSTS` entries; redirects must remain on listed hosts.
- Device tools are owner-only and need Google sign-in. The Worker never contacts the local agent.
- The device token lives in browser memory only. It is not stored, logged, or sent to the Worker.
- `ULTRON_DEVICE_SIGNING_SECRET` stays in the Worker and is never sent to the browser.
- The local agent listens on `127.0.0.1` only, checks the `Host` header, rejects duplicate `Host` headers, and allows only the configured browser origin.
- Worker logs contain operational metadata, not prompts, tokens, or account emails.

## Known limitations

- Research citations are available only when Google Search grounding succeeds. Backup providers cannot claim live source verification.
- The demo link above opens the live app; a recorded animated demo GIF has not yet been added.
- Cloud conversation archives are bounded and text-only. They are not an unlimited raw transcript store.
- Connected-app tools remain owner-only.
- Available intelligence tiers depend on the model IDs configured in Cloudflare Worker variables.
- Device actions run only in the browser, on one phone at a time. A phone action that has already started cannot be undone.
- Worker replay claims are atomic within the Durable Object transaction and expire after their claim window. The local agent also has short-lived in-memory duplicate suppression, which resets when that process restarts.
- Device tools need a Chromium-based browser (Chrome or Edge) for Private Network Access.

## License

No license is currently specified. All rights remain with the repository owner unless a license is added.
