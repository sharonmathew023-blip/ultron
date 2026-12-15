# ULTRON Autopilot Operational Guide

`ultron-autopilot.ps1` automates ULTRON repository audits, test verification, deployment preflight checks, live status reporting, and guarded deployments from one PowerShell entry point.

It supports **Windows PowerShell 5.1** and **PowerShell 7**, while keeping all existing Phase 1–4 Codex phase-runner behavior (`-Mode Full`) intact.

## Quick Commands

Run from `C:\Users\ADMIN\Documents\ULTRON` (use `-ExecutionPolicy Bypass` if local script execution policy restricts unsigned `.ps1` scripts):

```powershell
# 1. Read-only audit: git state, wrangler.toml bindings, secrets (names only), DO config, live health
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\ultron-autopilot.ps1 -Mode Audit

# 2. Full verification: JS/PS syntax, all Node suites, PowerShell suites, and wrangler deploy --dry-run
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\ultron-autopilot.ps1 -Mode Test

# 3. Preflight: runs Audit + Test, checks cross-layer 3-action device limits & rollback readiness
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\ultron-autopilot.ps1 -Mode Preflight

# 4. Status: git state, latest Cloudflare production deployment, missing config, latest saved test/preflight state
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\ultron-autopilot.ps1 -Mode Status

# 5. Deploy: runs Preflight, blocks on any critical failure, prevents duplicates, requires confirmation
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\ultron-autopilot.ps1 -Mode Deploy
```

## Modes

| Mode | Mutates Production? | Purpose |
| --- | --- | --- |
| `Audit` | No (read-only) | Inspects Git status, `wrangler.toml`, Durable Object & rate-limit bindings, Cloudflare auth, deployment history, missing secret names, and `/health`. |
| `Test` | No | Runs `node --check`, PowerShell parser validation, all `tests/*.test.mjs`, `worker.test.mjs`, `tests/issue-runner.test.ps1`, `tests/autopilot.test.ps1`, and `wrangler deploy --dry-run`. |
| `Preflight` | No | Runs `Audit` + `Test`, verifies cross-layer 3-action device limits (`worker.js`, `device-client.js`, `device-agent/agent.js`), frontend/backend compatibility, and rollback readiness. Outputs a PASS/FAIL checklist. |
| `Status` | No (read-only) | Summarizes Git state, live Cloudflare production deployment, missing configuration, latest test results, and deployment readiness. |
| `Deploy` | Yes (with confirmation) | Re-runs `Preflight`, refuses if any critical check fails or if the same fingerprint was already deployed (`-ForceDeploy` overrides), requires interactive `DEPLOY` or `-ConfirmDeploy`, deploys Worker first, verifies `/health` and `/device/verify`, saves deployment metadata, and never auto-rolls back. |
| `Full` | No (isolated worktree) | Existing Phase 1–4 isolated Codex phase-runner (`Invoke-UltronAutopilot`). |

## Optional Flags

- `-ConfirmDeploy`: Confirms deployment non-interactively (after interactive review).
- `-IncludeFrontendPublish`: Pushes clean `main` to `origin` after Worker deployment succeeds (refuses if working tree has uncommitted edits).
- `-ForceDeploy`: Overrides duplicate-fingerprint protection.
- `-CommandTimeoutSeconds <int>`: Per-command timeout (default `300`, range `10..3600`).
- `-StateRoot <path>`: External directory for logs, reports, and deployment history (default `%LOCALAPPDATA%\ULTRON\autopilot`; must stay outside the repository).

## Logs and Artifacts

All logs, JSON reports, and deployment records are stored **outside** the repository under `%LOCALAPPDATA%\ULTRON\autopilot`:
- `logs\*.jsonl`: Structured UTC timestamped logs and per-step command logs.
- `reports\audit-latest.json`, `reports\test-latest.json`, `reports\preflight-latest.json`
- `deployments\latest-deploy.json`: Fingerprint, deployed Worker version ID, and previous version ID for manual rollback.

A sanitized example preflight output is checked in at [sample-preflight-report.json](sample-preflight-report.json).
