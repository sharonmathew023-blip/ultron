# ULTRON Unified Agent Architecture — Migration Plan

Status: draft for review. No application code has been changed.
Date: 2026-12-13. Branch: `freebuff/a65575245c29ea1ad54b4112`.

## 1. Scope and method

This plan maps every existing module to one unified Gemini agent loop with one
trusted tool registry. It is based on a direct read of the repository, not on
assumptions:

- `worker.js` (2,103 lines), `modes.js`, `identity.js`, `memory.js`
- `device-bridge.js`, `device-client.js`, `device-registry.js`
- `device-agent/agent.js`, `device-agent/server.js`, `device-agent/adb.js`
- `index.html` (4,500 lines), `skill-engine.js`, `skill-rules.js`, `builtin-skills.js`
- `wrangler.toml`, `.github/workflows/ci.yml`, `tests/*.mjs`, `worker.test.mjs`
- MCP specification 2026-07-28 and Composio's public MCP documentation

## 2. What exists today

### 2.1 Request paths

`POST /chat/completions` has four mutually exclusive execution paths, selected
by body flags:

| Path | Trigger | Code | Loop owner |
| --- | --- | --- | --- |
| Plain chat | no flag | `callGemini` + fallback | none (single call) |
| Connected apps | `enableTools: true` | `runComposioToolAgent` | Worker, up to 5 rounds |
| Phone | `deviceTools: true` | `runDeviceToolAgent` | Browser `runDeviceLoop`, one Worker call per action |
| Images | message text/images | FLUX paths | none |

The browser also calls `/browse`, `/composio/*`, `/conversations`, `/memory`.

### 2.2 Module map to the target architecture

| Existing module | Current role | Target role | Action |
| --- | --- | --- | --- |
| `worker.js` | Auth, rate limits, routing, prompts, all three loops, device signing, MCP client | HTTP edge + policy enforcement + loop orchestration | Edit in phases; split out registry, policy, MCP client, loop |
| `modes.js` | Chat/Research prompt injection | Prompt layer inside the loop | Keep unchanged |
| `identity.js` | Identity/personality prompt | Prompt layer inside the loop | Keep unchanged |
| `skill-rules.js` | Skill scanning | Tool-grant narrowing input to policy | Keep; policy reads its result |
| `skill-engine.js` | Skill UI | Unchanged | Keep |
| `builtin-skills.js` | Built-in skill text | Unchanged | Keep |
| `memory.js` | Client-side fact ranking | Unchanged | Keep |
| `device-registry.js` | Read-only diagnostic registry (5 tools) | Source for device diagnostic tools | **Currently orphaned**: no runtime file imports it. Wire into the unified registry |
| `device-bridge.js` | ADB argv builder, 4 actions | Local bridge tool handlers | Extend: list devices, diagnostics; require serial |
| `device-agent/adb.js` | `spawn` with argv array, 20 s timeout, 9 MB cap | Same, with cancellation | Change `spawn` to `execFile`; add abort |
| `device-agent/agent.js` | Local HTTP server, token, origin, one action at a time | Local tool executor for phone + workspace | Extend routes; add workspace guard |
| `device-client.js` | Browser device client, permit gate | Browser tool executor for local tools | Extend frame handling; keep permit closure |
| `index.html` | UI + inline app logic | UI + approval surface + local tool runner | Targeted edits only |
| `wrangler.toml` | KV + rate limits + AI | Add Durable Object binding and SQLite migration | Edit in Phase 4 |
| `worker.test.mjs`, `tests/*` | 200+ existing assertions | Must all stay green | Keep; add new suites |
| `ultron-particles.js`, `styles.css`, `skill-engine.css`, `privacy.html` | Presentation | Unchanged | Keep |

### 2.3 Findings that change the proposed design

1. **The agent loop cannot live only in the Worker.** ADB runs on the user's
   computer and needs a human approval. A Worker request cannot pause for that.
   The loop state must be durable, and local tools must be a suspend/resume step.
2. **`device-registry.js` is dead code at runtime.** It defines CPU, RAM,
   storage and battery diagnostics with a validated result shape, and only
   `tests/device-registry.test.mjs` imports it. The proposed diagnostics already
   exist; the work is wiring, not writing.
3. **The MCP client is pinned to protocol `2025-03-26`.** It always sends
   `initialize` and `notifications/initialized`, then relies on
   `Mcp-Session-Id`. There is no version negotiation and no fallback.
4. **Composio compatibility with 2026-07-28 is not documented.** Composio
   documents `https://connect.composio.dev/mcp` as streamable HTTP with an
   `x-consumer-api-key` header. Composio published an explainer about the new
   revision, but I found no statement that the hosted endpoint accepts it.
   This must be probed, not assumed.
5. **KV is already used as a lock.** `claimDeviceAction` serialises claims with
   an in-isolate `Map` and a KV read/write. That is best effort only. The plan
   moves atomic claims to a Durable Object.
6. **There is no workspace tool layer at all.** No filesystem or terminal tool
   exists today, so Workspace Guard is new surface, not a merge.
7. **Tool specs are duplicated four times** (`worker.js`, `device-bridge.js`,
   `device-client.js`, `device-registry.js`) and held together by
   `tests/device-contract-parity.test.mjs`. One canonical registry must replace
   this, without breaking the browser, which loads classic scripts.

## 3. Target architecture

```
Browser (index.html)
  |  signed SSE + tool-result frames
  v
Worker edge  --- auth, rate limit, CORS, body limits  (unchanged)
  |
  v
Agent orchestrator  --- loop state in Durable Object (SQLite)
  |        |
  |        +--> Policy engine  --- decides allow / approve / deny
  |        |
  |        +--> Unified tool registry  --- ids, targets, risk, schemas
  |
  +--> Worker tool adapters: web.read, Composio MCP, github.read
  +--> Local bridge adapter: phone + workspace (suspend/resume via browser)
```

New modules (small, single purpose):

| New file | Purpose |
| --- | --- |
| `tool-registry.js` | Canonical tool definitions, IDs, targets, risk, JSON schema, validation |
| `policy-engine.js` | Server-side decision for every call, grant narrowing, argument checks |
| `mcp-client.js` | Dual-era MCP client, schema cache, timeout, result compaction |
| `agent-loop.js` | One ReAct loop: iterations, dedupe, cancellation, error recovery |
| `conversation-do.js` | Durable Object: conversation state and loop checkpoints |
| `workspace-guard.js` | Path jail, file and command policy for local tools |
| `tests/tool-registry.test.mjs` | Registry invariants |
| `tests/policy-engine.test.mjs` | Allow/approve/deny matrix |
| `tests/agent-loop.test.mjs` | Multi-tool, caps, recovery, cancellation |
| `tests/mcp-dual-era.test.mjs` | Legacy and stateless transports |
| `tests/cross-layer.test.mjs` | Worker → loop → local agent → result |

No existing module is deleted. Old paths stay behind a flag until the new path
matches them in tests.

## 4. Unified tool registry

### 4.1 Entry shape

```js
{
  id: "device.screenshot",        // stable, unique, namespaced
  target: "local_bridge",         // worker | local_bridge | browser
  risk: "sensitive_read",         // read | sensitive_read | destructive | restricted
  ownerOnly: true,
  description: "...",
  params: { ...JSON Schema... },
  validate(args),                 // returns clean args or an error
  compact(result),                // small structured result for Gemini
  timeoutMs, maxOutputBytes
}
```

Rules:

- The registry is the only source of `risk`. A `risk` field from Gemini is
  stripped and ignored. Policy reads the registry entry, never the model output.
- IDs are namespaced by owner: `device.*`, `workspace.*`, `mcp.composio.*`,
  `web.read`, `github.read`.
- `validate` returns a new object built from declared fields only. Unknown
  fields are rejected, not dropped silently. This is what
  `device-bridge.js` already does and it stays the pattern.
- Declaration names keep the current `device_*` names, so existing signed
  frames and clients keep working. The registry ID is separate from the
  Gemini declaration name.

### 4.2 Risk classes

| Class | Meaning | Examples | Default decision |
| --- | --- | --- | --- |
| `read` | Public or low-sensitivity read | `web.read`, `device.list_devices`, `device.cpu` | allow (owner + grant) |
| `sensitive_read` | Reads private data | `device.screenshot`, `workspace.read_file`, GitHub private repo read | allow, log, owner only |
| `destructive` | Changes state | `device.tap`, `device.swipe`, `device.open_app`, `workspace.write_file` | approve per call |
| `restricted` | Can reach many operations | `COMPOSIO_MULTI_EXECUTE_TOOL`, terminal, package install | policy inspection + explicit approve |

`COMPOSIO_MULTI_EXECUTE_TOOL` stays `restricted` and keeps the existing
GitHub-read-only slug check, moved from the loop into the policy engine so it
cannot be bypassed by a different caller.

### 4.3 Duplicate-source rule

`tool-registry.js` becomes canonical for the Worker and the local agent. The
browser cannot import it without a build step, and this project has no build.
So `device-client.js` keeps its defensive argument checks, and
`device-contract-parity.test.mjs` is extended to compare the browser copy with
the canonical registry. Duplication is therefore explicit and tested, not
accidental.

## 5. Policy engine

Every call passes `authorize({ identity, toolId, args, grants, context })`.
It returns `{ decision: "allow" | "approve" | "deny", reason, cleanArgs }`.

Order of checks, fail closed:

1. Identity verified server-side; owner check where `ownerOnly`.
2. Tool exists in the registry, and the model's claimed risk is discarded.
3. Skill grants: a skill may narrow, never widen. No manifest means baseline
   grants only (`web.read`, `github.read`).
4. Argument validation from the registry.
5. Rate limit and per-turn caps (tool calls, device actions, bytes).
6. Risk class decision. `restricted` also runs its inspector (for example the
   GitHub read-only slug regex).
7. Approval: Worker mints a signed frame bound to tool ID, args, round, owner
   and expiry. The browser shows the dialog and holds a one-shot permit for the
   local action. **A browser callback can never mint an approval for a tool the
   Worker did not frame.** The existing `device-client.js` permit closure is
   kept as-is.

Signed SSE authorization is preserved. `deviceSignatureInput` stays
byte-compatible (`ultron-device\nv1\n...`) during migration; a new `v2` input
that includes the tool ID is added alongside, never replacing v1 in place.

## 6. MCP migration

Facts from the specification:

- `2026-07-28` removes protocol sessions and `Mcp-Session-Id`.
- It removes `initialize` / `notifications/initialized`.
- Each request carries `_meta` with protocol version and client capabilities.
- `server/discover` is mandatory for servers, optional for clients.
- Streamable HTTP adds `Mcp-Method` / `Mcp-Name` headers and removes the GET
  stream.
- A dual-era client should send a modern request first, inspect a `400` body,
  and fall back to legacy only when the body is not a recognised modern error.

Implementation:

1. `mcp-client.js` with `modern` and `legacy` transports behind one interface
   (`listTools`, `callTool`).
2. Era detection once per endpoint: modern `tools/list` → on modern JSON-RPC
   error keep modern; on other failure run `initialize` and use legacy.
3. Cache: KV key `mcp:tools:v1:<endpoint>` with `expirationTtl` (10 min).
   Cache the detected era with the schema. Respect expiry; a miss refetches.
   Never cache tool results, tokens or user data in KV.
4. Timeouts: 20 s per MCP request, 8 s for discovery, bounded pagination
   (current 8 pages stays).
5. Result compaction: current 18,000-character `JSON.stringify` is replaced by
   a size-capped structured object with truncation markers.
6. Composio probe: with a live `ck_...` key, send one modern `tools/list` and
   record the result. **Do not remove `initialize` until that probe passes.**
7. Preserve the legacy path permanently, selected by the probe result.

## 7. Local bridge

### 7.1 Phone

| Tool | Change |
| --- | --- |
| `device.list_devices` | New. Parse `adb devices -l`. Returns serial, state, model. |
| `device.open_app`, `device.screenshot`, `device.tap`, `device.swipe` | Require an explicit serial; reject when absent or unknown |
| `device.info`, `device.cpu`, `device.memory`, `device.storage`, `device.battery` | Wire existing `device-registry.js` definitions to adb reads |

- Serial rule: the agent accepts `ULTRON_DEVICE_SERIAL` as an explicit
  configured default. Without it, a device-specific call must name a serial
  from the last `list_devices` result. An empty or guessed serial is refused.
- Commands stay argument arrays. `spawn` becomes `execFile` with the same
  array shape; the array is better suited to a fixed program and explicit args.
- Per-call timeout (20 s, 5 s for `list_devices`), output cap (9 MB total,
  500 stderr chars), and a cancellation route. Cancellation kills the child
  process and reports `cancelled`, never `failed`.
- Diagnostics use `getprop`, `/proc/meminfo`, `/proc/loadavg`, `df`, and
  `dumpsys battery`. Parsing lives in `device-bridge.js` and is unit-tested
  with fixtures; results are rebuilt field by field.

### 7.2 Workspace Guard (new)

Local only, deny by default:

- Root from `ULTRON_WORKSPACE_ROOT`. All paths resolved and checked against the
  real root after `realpath`; symlinks that escape are refused.
- `workspace.list_dir`, `workspace.read_file` first (read-only, size capped).
- `workspace.write_file` behind `destructive` approval.
- `workspace.run_command` behind `restricted`, requires
  `ULTRON_ENABLE_TERMINAL=1`, a fixed program allowlist, argv arrays, no shell,
  timeout, output cap, and per-call approval. It is off by default.
- Token, origin, Host and rate rules of the agent apply unchanged.

## 8. Durable Objects

- Add one class, `ConversationAgent`, with SQLite storage:
  `[[durable_objects.bindings]]` and `[[migrations]] new_sqlite_classes`.
- One object per `sha256(sub + ":" + threadId)`. It stores loop checkpoints:
  messages, iteration count, pending call, approval state, compact results.
- Atomicity: the object is the single writer for its conversation. Device
  replay claims move here, with an expiry column, replacing the KV claim.
  KV keeps only cacheable data: model cooldowns and MCP schema cache.
- No prompt text in DO keys, no secrets in DO storage, no cross-user objects.
- Fallback: if the binding is missing, the Worker returns `503` for tools and
  plain chat still works. This matches today's device failure mode.
- Compatibility: DO SQLite requires a recent `compatibility_date`.
  `wrangler.toml` already has `2026-11-07`. Confirm the account plan and
  limits before Phase 4; state that check in the phase report.

## 9. Agent loop

One loop for every mode:

```
load conversation -> build prompt (mode + identity + skills)
loop:
  call Gemini with registry function declarations
  if text only -> stream text, done
  for each call (max N per round):
     authorize -> execute or suspend for local approval
     validate + compact result -> append functionResponse
  stop on: no tool calls, iteration cap, budget, cancel, repeated call
```

Bounds:

- 8 model iterations per turn.
- 6 tool calls per turn; 3 device actions per turn (existing cap).
- One call per `(toolId, canonical args)`; a repeat is refused.
- Total budget 45 s of model time, 55 s client deadline (existing values).
- Cancellation: `AbortSignal` plus a DO flag checked before every tool call.
- Error recovery: a tool error returns `{ok:false, code, message}` to the model.
  One repair attempt is allowed per failed call; the second failure stops the
  loop with a clear message. No automatic retry of a destructive call.

Streaming keeps the OpenAI-compatible SSE contract. Local tool frames extend
the current `ultron_device_request` frame with `toolId` and `target`; `name`
keeps the legacy value so the current client still works.

## 10. Phases

Each phase is independently testable, keeps all existing tests green, and has a
flag or a reversible boundary. No commit or push without approval.

| Phase | Work | Files | Exit gate |
| --- | --- | --- | --- |
| P0 | This plan, reviewed | `docs/unified-agent-migration-plan.md` | User approves |
| P1 | Registry skeleton + policy engine, no behaviour change | new `tool-registry.js`, `policy-engine.js`; register the four device actions and two read tools | Registry/policy tests; old suite green |
| P2 | MCP dual-era client + KV schema cache, old loop calls it | new `mcp-client.js`; `worker.js` client swapped | Legacy tests pass; live probe recorded |
| P3 | Phone bridge: list devices, serial required, diagnostics | `device-bridge.js`, `device-agent/*`, `device-registry.js` wiring | Bridge/agent/parity tests; real adb if hardware |
| P4 | DO conversation state + atomic claims, behind a flag | `conversation-do.js`, `wrangler.toml`, `worker.js` | DO tests; KV fallback tested |
| P5 | Unified loop replaces the three branches behind `UNIFIED_AGENT=1` | `agent-loop.js`, `worker.js`, `index.html` | Multi-tool, cancel, cap tests; old path still green |
| P6 | Workspace read-only tools | `workspace-guard.js`, agent, registry | Jail-escape and size tests |
| P7 | Terminal tool, off by default | `workspace-guard.js`, agent | Allowlist, approval, timeout tests |
| P8 | Flip default, remove old branches after parity proof, docs | `worker.js`, `index.html`, READMEs, CI | Full suite; manual browser check |
| P9 | Real hardware + live MCP + deploy check | none | Separate deployment report |

## 11. Test plan

Existing: `worker.test.mjs` (85), `device-client` (21), `device-contract-parity`
(4), `device-agent` (17), `device-bridge` (17), `device-registry` (17),
`composer` (13), chat menu (6), modes (7), client-timeout (2), identity (8),
memory (5), plus inline-scripts, skill-engine, security, and `node --check`.

New coverage:

- Registry: unique IDs, risk present on every entry, schema round-trip, unknown
  fields rejected, model-supplied risk ignored.
- Policy: allow/approve/deny matrix, skill narrowing, non-owner refusal,
  GitHub write slug blocked, approval replay refused, expiry refused.
- Loop: two tools in one request, three iterations, iteration cap, repeated
  call refused, tool error recovery, cancellation mid-loop, no duplicate
  destructive call.
- Cross-layer: Worker → fake local agent over HTTP → validated result → final
  text; asserts token and origin checks still apply.
- MCP: legacy handshake, modern self-describing request, 400 fallback,
  cache hit, cache expiry, malformed result.
- ADB: serial required, unknown serial refused, diagnostics parsing from
  fixtures, timeout and output cap, cancellation kills the child.
- Real hardware: one manual run of `list_devices` and `battery` recorded in the
  phase report when a phone is available.

## 12. Risks and open questions

1. **Composio support for 2026-07-28 is unverified.** The plan keeps legacy as
   the default until a live probe passes. Do not remove `initialize` on a
   guess.
2. **Local tools cannot run inside a Worker request.** The loop must suspend
   and resume; this is the main new complexity and the main place a bug could
   break approvals.
3. **Workspace tools are the largest new risk.** Read-only first; terminal off
   by default; no shell; root jail tested with symlink and `..` attacks.
4. **DO availability and plan limits** need confirmation before Phase 4.
5. **Browser approval is presentation, not authority.** The permit closure in
   `device-client.js` is the only thing that can start a local action; it must
   stay unexported.
6. **Two loops during migration** (old and new) must not both run a call. One
   flag, checked once at the edge.
7. **Model behaviour** across a unified declaration set is untested. Tool
   descriptions and a compact result format need a live check, not only unit
   tests.

Decisions needed before P1:

- Approve the canonical registry location (`tool-registry.js`) and the
  tested-duplicate rule for the browser.
- Approve the DO plan, or keep KV best-effort claims for now.
- Confirm the Composio key is available for a live protocol probe.
- Confirm the terminal tool is wanted at all, and its allowlist.

## 13. Non-goals

- No UI redesign, no new pages, no new providers.
- No write access to connected apps beyond the current GitHub read-only rule.
- No removal of Google sign-in, rate limits, skill scanning, or signed frames.
- No commit, push or deploy in this plan phase.
