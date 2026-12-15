// ULTRON policy engine: the server-side decision for every tool call.
//
// Rules this file enforces:
//  - The registry, not the model, supplies the risk class.
//  - Arguments are validated before any decision that could execute.
//  - A skill may narrow grants, never widen them.
//  - Owner-only tools need a verified owner identity from the Worker, not the browser.
//  - Destructive and restricted calls return "approve". An approval is a Worker-signed
//    frame. A browser callback, permit or body flag can never create one here.
//
// Pure code: no network, no storage, no child_process, no shell, no permit minting.

import { getTool, RISK_LEVELS, isReviewedComposioReadTool } from "./tool-registry.js";

export const POLICY_VERSION = 1;

export const MAX_TOOL_CALLS_PER_TURN = 6;
export const MAX_DEVICE_ACTIONS_PER_TURN = 3;

// The only grants a skill manifest may ask for. Anything else is ignored.
export const GRANTABLE_TOOLS = Object.freeze(["web.read", "github.read"]);
export const BASELINE_GRANTS = Object.freeze(["web.read", "github.read"]);

// Same rule as the current Worker loop: only GitHub read verbs may run.
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function deny(code, message, status = 400) {
  return { allowed: false, decision: "deny", code, message, status };
}

function verifiedIdentity(identity) {
  return Boolean(identity)
    && typeof identity === "object"
    && typeof identity.sub === "string"
    && identity.sub.length >= 1
    && identity.sub.length <= 255
    && identity.email_verified === true;
}

function isOwner(identity, env) {
  const ownerEmail = String(env && env.ULTRON_OWNER_EMAIL || "").trim().toLowerCase();
  if (!ownerEmail) return { ok: false, configured: false };
  const email = String(identity && identity.email || "").trim().toLowerCase();
  return { ok: email.length > 0 && email === ownerEmail, configured: true };
}

// A skill manifest replaces the baseline with its own allowed tool ids. Unknown or
// non-string entries are dropped, so a malformed skill cannot grant a new tool.
function resolveGrants(grants) {
  if (grants === undefined || grants === null) return new Set(BASELINE_GRANTS);
  if (!Array.isArray(grants)) return null;
  const allowed = new Set();
  for (const grant of grants.slice(0, 8)) {
    if (typeof grant === "string" && GRANTABLE_TOOLS.includes(grant)) allowed.add(grant);
  }
  return allowed;
}

function resolveCounters(counters) {
  const value = counters && typeof counters === "object" ? counters : {};
  const toolCalls = Number.isInteger(value.toolCalls) && value.toolCalls >= 0 ? value.toolCalls : 0;
  const deviceActions = Number.isInteger(value.deviceActions) && value.deviceActions >= 0 ? value.deviceActions : 0;
  return { toolCalls, deviceActions };
}

// Extra check for a restricted tool whose arguments can reach many upstream actions.
function inspectRestrictedCall(toolId, args) {
  if (toolId === "mcp.composio.multi_execute_tool") {
    const tools = Array.isArray(args.tools) ? args.tools : [];
    for (const item of tools) {
      const slug = item && typeof item.tool_slug === "string" ? item.tool_slug : "";
      if (!isReviewedComposioReadTool(slug)) {
        return { ok: false, error: "ULTRON permits GitHub read-only tools only. This requested action was blocked." };
      }
    }
  }
  return { ok: true };
}

/**
 * Decides one tool call.
 *
 * Input: { identity, toolId, args, grants?, env?, counters?, claimedRisk? }
 * - identity: verified Google claims from the Worker. Never a browser object.
 * - grants: skill tool ids, or undefined for the baseline.
 * - counters: calls already made in this turn.
 * - claimedRisk: ignored. It exists only so tests can prove it is ignored.
 *
 * Output:
 * - allow:   { allowed: true, decision: "allow", toolId, risk, args }
 * - approve: { allowed: false, decision: "approve", code: "approval_required",
 *              approval: { toolId, risk, args, requiresWorkerSignature: true } }
 * - deny:    { allowed: false, decision: "deny", code, message, status }
 *
 * Executors must use the returned clean args and must not run anything when
 * allowed is false. This function never executes a tool and never mints a permit.
 */
export function authorizeToolCall(request) {
  const input = request && typeof request === "object" ? request : {};

  const tool = getTool(input.toolId);
  if (!tool) return deny("unknown_tool", "Unknown tool.", 400);
  if (!tool.enabled) return deny("tool_disabled", "This tool is not available yet.", 503);
  if (!RISK_LEVELS.includes(tool.risk)) return deny("bad_registry", "Tool risk is not configured.", 503);

  if (!verifiedIdentity(input.identity)) {
    return deny("authentication_required", "Sign in with Google to use tools.", 401);
  }

  if (tool.ownerOnly) {
    const owner = isOwner(input.identity, input.env);
    if (!owner.configured) return deny("owner_not_configured", "Owner access is not configured.", 503);
    if (!owner.ok) return deny("owner_required", "This tool is restricted to the ULTRON owner account.", 403);
  }

  const grants = resolveGrants(input.grants);
  if (!grants) return deny("invalid_grants", "Tool grants are not valid.", 400);
  if (tool.grant && !grants.has(tool.grant)) {
    return deny("grant_missing", "The active skills do not grant " + tool.grant + ".", 403);
  }

  const counters = resolveCounters(input.counters);
  if (counters.toolCalls >= MAX_TOOL_CALLS_PER_TURN) {
    return deny("tool_limit", "Too many tool calls in one turn.", 429);
  }
  if (tool.family === "device_action" && counters.deviceActions >= MAX_DEVICE_ACTIONS_PER_TURN) {
    return deny("device_limit", "Too many phone actions in one turn.", 429);
  }

  const checked = tool.validate(input.args);
  if (!checked.ok) return deny("invalid_arguments", checked.error, 400);

  const inspected = inspectRestrictedCall(tool.id, checked.args);
  if (!inspected.ok) return deny("restricted_action", inspected.error, 403);

  if (tool.risk === "read" || tool.risk === "sensitive_read") {
    return {
      allowed: true,
      decision: "allow",
      toolId: tool.id,
      risk: tool.risk,
      target: tool.target,
      args: checked.args,
      sensitive: tool.risk === "sensitive_read",
    };
  }

  return {
    allowed: false,
    decision: "approve",
    code: "approval_required",
    toolId: tool.id,
    risk: tool.risk,
    target: tool.target,
    args: checked.args,
    approval: {
      toolId: tool.id,
      risk: tool.risk,
      args: checked.args,
      requiresWorkerSignature: true,
      permitSource: "worker",
      browserCallbackMayAuthorize: false,
    },
  };
}
