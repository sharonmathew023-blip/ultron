# ULTRON local device agent

A small server on your own computer. It runs a short list of adb actions on the phone
that is connected by USB. It listens on `127.0.0.1` only, so the network cannot reach it.

## What it can do

| Action | What it does | Risk |
| --- | --- | --- |
| `open_app` | Opens an installed app by package name, for example `com.google.android.youtube` | control |
| `screenshot` | Takes one screenshot and returns PNG data | read |
| `tap` | Taps one point `{x, y}` | control |
| `swipe` | Swipes from `{x1, y1}` to `{x2, y2}` over `durationMs` | control |

There is no shell action. Arguments are numbers and one package name. The action name and
every argument are checked by `device-bridge.js` before adb runs. Commands are passed to
adb as an argument list, never as a shell string.

## Run it

Requirements: Node.js 22+, the Android platform tools (`adb`), USB debugging on the
phone, and one authorised device (`adb devices` shows it as `device`).

Use three different values. The Worker alone holds the signing secret.
The agent and Worker share the verification secret. The browser gets only
the local agent token. Both local values must be at least 32 characters.
Keep them out of shell history, chat and source control.

On Windows with PowerShell, run these commands from the repository root.
The prompt asks for the existing Worker verification secret. The generated
token goes to your clipboard for **Settings → Connections → Android phone**. Clear the
clipboard after pasting the token.

```powershell
$env:ULTRON_DEVICE_AGENT_VERIFY_SECRET = [System.Net.NetworkCredential]::new('', (Read-Host 'Worker verification secret' -AsSecureString)).Password
$env:ULTRON_AGENT_TOKEN = node -p "require('crypto').randomBytes(36).toString('base64url')"
Set-Clipboard -Value $env:ULTRON_AGENT_TOKEN
node device-agent/server.js
```

On macOS or Linux, set `ULTRON_DEVICE_AGENT_VERIFY_SECRET` and a separate
`ULTRON_AGENT_TOKEN` through your secret manager, then run `node device-agent/server.js`.

The agent checks the signed action with the Worker at `/device/verify`
before the terminal prompt and again after approval. If verification fails,
the agent refuses the action.

It runs one action at a time and answers `429` while another action is still running. Signed action IDs are remembered until proof expiry (in memory; not across restarts).
This stops two screenshots from sharing the same file on the phone.
The local server also asks for an explicit `yes` in its PowerShell console before each
ADB action. Approval expires after 45 seconds or when the browser request is cancelled. Browser approval alone cannot authorize the local executor. If stdin is not
available or the answer is anything other than `yes`, the action is denied.

Optional settings:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ULTRON_AGENT_PORT` | `8765` | Local port |
| `ULTRON_DEVICE_SERIAL` | one unambiguous device | Target one device, passed as `adb -s` |
| `ULTRON_AGENT_ORIGINS` | `https://sharonmathew023-blip.github.io` | Comma-separated browser origins that may call it. Add `http://localhost:8000` to use a local copy of the site. |
| `ADB_PATH` | `adb` | Full path to the adb program |

## Call it

```bash
curl -s http://127.0.0.1:8765/health -H "x-ultron-agent-token: $ULTRON_AGENT_TOKEN"

# /verify and /action require both a matching x-ultron-request-id and a Worker-signed proof:
curl -s -X POST http://127.0.0.1:8765/verify \
  -H "content-type: application/json" \
  -H "x-ultron-agent-token: $ULTRON_AGENT_TOKEN" \
  -H "x-ultron-request-id: $PROOF_ID" \
  -d '{"proof":{"id":"'"$PROOF_ID"'","name":"device_tap","args":{"x":540,"y":1200},"round":1,"expiresAt":1800000000000,"sub":"<google-sub>","signature":"<worker-hmac-signature>"}}'

curl -s -X POST http://127.0.0.1:8765/action \
  -H "content-type: application/json" \
  -H "x-ultron-agent-token: $ULTRON_AGENT_TOKEN" \
  -H "x-ultron-request-id: $PROOF_ID" \
  -d '{"name":"tap","args":{"x":540,"y":1200},"proof":{"id":"'"$PROOF_ID"'","name":"device_tap","args":{"x":540,"y":1200},"round":1,"expiresAt":1800000000000,"sub":"<google-sub>","signature":"<worker-hmac-signature>"}}'
```

`GET /health` returns the protocol version, allowed action names, serial, and ADB readiness (`adbReady`, `adbStatus`). A running server alone does not mean an Android phone is authorized. If multiple devices are attached, set `ULTRON_DEVICE_SERIAL` explicitly. The first ready device stays selected until you restart the agent. To switch phones, restart the agent and reconnect in Settings.
`POST /verify` checks the Worker-signed proof against `/device/verify`.
`POST /action` returns `{ "ok": true, "action": "...", "result": { ... } }` on success, or
`{ "ok": false, "error": "..." }` with status 400 for a bad call, 403 for a local denial or rejected proof,
429 when busy or rate-limited, 503 if Worker verification is unavailable, or 502 for a failed adb step.
Device text from adb is never sent back. A screenshot leaves no file on the phone: the
temp file is deleted even when the read step fails. The PNG does go to the browser, then
to the Cloudflare Worker and Google Gemini when the model reads it.

## Check the USB connection

In a second PowerShell window at the repository root, paste the local
agent token into the masked prompt. This checks `GET /health` only.

```powershell
$env:ULTRON_AGENT_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Local agent token' -AsSecureString)).Password
node device-agent/smoke.mjs --check
```

If you changed the port, set `ULTRON_AGENT_URL` to the matching loopback
origin. For `unauthorized`, unlock the phone and accept the USB debugging
prompt. For `offline`, reconnect the cable. For `adb_unavailable`, check
`ADB_PATH` and restart the agent.

A passing check confirms the local connection only. To check the deployed
Worker too, open ULTRON on the same computer and ask it to open Android
Settings. Verify the action and phone in both prompts before approving.
Keep the Worker signing secret off the PC.

The optional full smoke script without `--check` is for isolated test
deployments with a matching test signing key and a disposable device.
It saves a screenshot in the temp directory, opens an app, taps and swipes.
Each action still needs terminal approval.

## Unit tests

```bash
node --test tests/device-bridge.test.mjs
node --test tests/device-agent.test.mjs
```

These tests use simulated ADB responses and need no USB phone.

## How the app uses it

The browser calls this server directly. The Worker never connects to it: the local server
makes an authenticated HTTPS verification request to the Worker, which verifies the
complete signed action proof. Browser approval cannot substitute for that check. In the
app, open Settings → Connections → Android phone, paste the local agent token, and press Connect.
The PowerShell console still requires typing `yes` for each action, and a turn runs at
most three actions. See the main `README.md` for the full setup.

## Limits

- The phone screen size is not read. Use coordinates that fit the real panel.
- One action per request. No recording, no video, no app data, no shell.
- One phone at a time. The server listens on `127.0.0.1` only.
