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

```bash
# Windows PowerShell
$env:ULTRON_AGENT_TOKEN = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 48 | % {[char]$_})
node device-agent/server.js
```

```bash
# macOS or Linux
ULTRON_AGENT_TOKEN="$(node -e "console.log(require('crypto').randomBytes(36).toString('base64url'))")" node device-agent/server.js
```

Keep the token out of git and out of chat. The server refuses to start without a token
of 32 characters or more. It also refuses a malformed device serial.

The local server must also verify each Worker-signed action. Set
`ULTRON_DEVICE_AGENT_VERIFY_SECRET` to a separate random value of at least 32 characters
both as a Cloudflare Worker Secret and in this local PowerShell session. The agent posts
the complete proof to the configured ULTRON Worker `/device/verify` endpoint. Missing
configuration, a rejected proof, or a network failure stops the action before the
PowerShell approval prompt and before ADB. Never put
this verification secret in the browser, a URL, or the repository.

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

`GET /health` returns the protocol version, allowed action names, serial, and ADB readiness (`adbReady`, `adbStatus`). A running server alone does not mean an Android phone is authorized. If multiple devices are attached, set `ULTRON_DEVICE_SERIAL` explicitly. The approved serial is pinned for each action.
`POST /verify` checks the Worker-signed proof against `/device/verify`.
`POST /action` returns `{ "ok": true, "action": "...", "result": { ... } }` on success, or
`{ "ok": false, "error": "..." }` with status 400 for a bad call, 403 for a local denial or rejected proof,
429 when busy or rate-limited, 503 if Worker verification is unavailable, or 502 for a failed adb step.
Device text from adb is never sent back. A screenshot leaves no file on the phone: the
temp file is deleted even when the read step fails. The PNG does go to the browser, then
to the Cloudflare Worker and Google Gemini when the model reads it.

## Check all four actions with the phone

Start the server in one window (with `ULTRON_AGENT_TOKEN` and `ULTRON_DEVICE_AGENT_VERIFY_SECRET`),
then run the smoke check in another window with the same `ULTRON_AGENT_TOKEN` plus
`ULTRON_DEVICE_SIGNING_SECRET` (matching the Worker secret so the smoke script can sign valid proofs; never store this secret in browser code or git):

```bash
# Windows PowerShell
$env:ULTRON_AGENT_TOKEN = "the same value as the server"
$env:ULTRON_DEVICE_SIGNING_SECRET = "the Worker ULTRON_DEVICE_SIGNING_SECRET"
node device-agent/smoke.mjs
```

```bash
# macOS or Linux
ULTRON_AGENT_TOKEN="the same value" ULTRON_DEVICE_SIGNING_SECRET="the Worker secret" node device-agent/smoke.mjs
```

It prints PASS or FAIL for health, screenshot, open_app, tap and swipe. It saves the
screenshot to your temp folder and exits with code 1 if any check fails. The default is
the YouTube app and a tap at 540,1200. Give other values like this:

```bash
node device-agent/smoke.mjs com.android.settings 540 1400
```

## Unit tests

```bash
node --test tests/device-bridge.test.mjs
node --test tests/device-agent.test.mjs
```

The tests inject a fake `exec`, so they need no phone and no adb.

## How the app uses it

The browser calls this server directly. The Worker never connects to it: the local server
makes an authenticated HTTPS verification request to the Worker, which verifies the
complete signed action proof. Browser approval cannot substitute for that check. In the
app, open Settings, then Phone control, paste the local agent token, and press Connect.
The PowerShell console still requires typing `yes` for each action, and a turn runs at
most three actions. See the main `README.md` for the full setup.

## Limits

- The phone screen size is not read. Use coordinates that fit the real panel.
- One action per request. No recording, no video, no app data, no shell.
- One phone at a time. The server listens on `127.0.0.1` only.
