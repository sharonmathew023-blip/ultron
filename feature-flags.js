// ULTRON feature flags. New execution paths stay off until a reviewed phase turns
// them on. Values are read from Worker variables, never from the browser request.

export const UNIFIED_AGENT_FLAG = "ULTRON_UNIFIED_AGENT";

// Only the exact strings "1" and "true" enable the flag. "yes", "on", "TRUE" and
// a browser-supplied body field cannot turn it on.
export function isUnifiedAgentEnabled(env) {
  const value = env && typeof env === "object" ? env[UNIFIED_AGENT_FLAG] : undefined;
  return value === "1" || value === "true";
}

export function executionMode(env) {
  return isUnifiedAgentEnabled(env) ? "unified" : "legacy";
}
