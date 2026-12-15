// ULTRON unified tool registry: the one canonical list of tools the agent may name.
//
// Rules this file enforces:
//  - Every tool has a unique id, a target, a server-owned risk class and a schema.
//  - Risk is set here, never read from a model response.
//  - Arguments are rebuilt from declared fields only. Unknown fields are refused.
//  - A tool is only usable when enabled is true. Disabled tools stay defined so the
//    contract does not change when the executor lands.
//
// Pure code: no network, no storage, no child_process, no shell. Execution adapters
// are added in later phases. This file only decides what a tool is and what it accepts.

export const TOOL_PROTOCOL_VERSION = 1;

// Exact GitHub MCP read tools reviewed against Composio's GitHub MCP catalog.
// Never infer read-only behavior from a prefix or substring. Unknown/new slugs
// remain blocked until their concrete operation is reviewed and added here.
export const COMPOSIO_READ_TOOL_ALLOWLIST = Object.freeze([
  "GITHUB_MCP_GET_COMMIT",
  "GITHUB_MCP_GET_FILE_CONTENTS",
  "GITHUB_MCP_GET_LABEL",
  "GITHUB_MCP_GET_LATEST_RELEASE",
  "GITHUB_MCP_GET_ME",
  "GITHUB_MCP_GET_RELEASE_BY_TAG",
  "GITHUB_MCP_GET_TAG",
  "GITHUB_MCP_GET_TEAMS",
  "GITHUB_MCP_GET_TEAM_MEMBERS",
  "GITHUB_MCP_ISSUE_READ",
  "GITHUB_MCP_LIST_BRANCHES",
  "GITHUB_MCP_LIST_COMMITS",
  "GITHUB_MCP_LIST_ISSUES",
  "GITHUB_MCP_LIST_ISSUE_FIELDS",
  "GITHUB_MCP_LIST_ISSUE_TYPES",
  "GITHUB_MCP_LIST_PULL_REQUESTS",
  "GITHUB_MCP_LIST_RELEASES",
  "GITHUB_MCP_LIST_REPOSITORY_COLLABORATORS",
  "GITHUB_MCP_LIST_TAGS",
  "GITHUB_MCP_PULL_REQUEST_READ",
  "GITHUB_MCP_SEARCH_CODE",
  "GITHUB_MCP_SEARCH_COMMITS",
  "GITHUB_MCP_SEARCH_ISSUES",
  "GITHUB_MCP_SEARCH_PULL_REQUESTS",
  "GITHUB_MCP_SEARCH_REPOSITORIES",
  "GITHUB_MCP_SEARCH_USERS",
]);

export function isReviewedComposioReadTool(slug) {
  return typeof slug === "string" && COMPOSIO_READ_TOOL_ALLOWLIST.includes(slug);
}

export const TOOL_TARGETS = Object.freeze({
  WORKER: "worker",
  LOCAL_BRIDGE: "local_bridge",
  MCP: "mcp",
});

// Ordered from least to most dangerous. The policy engine maps these to decisions.
export const RISK_LEVELS = Object.freeze(["read", "sensitive_read", "destructive", "restricted"]);

export const DEVICE_COORD_MAX = 10_000;
export const DEVICE_SWIPE_MS = Object.freeze({ min: 50, max: 3_000 });
export const DEVICE_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}(\.[A-Za-z0-9_]{1,40}){1,6}$/;
const MCP_TOOL_SLUG_RE = /^[A-Za-z][A-Za-z0-9_]{2,80}$/;
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const HTTPS_URL_RE = /^https:\/\/[^\s<>"']{1,2000}$/;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const int = (min, max, description) => Object.freeze({ kind: "int", min, max, description });
const text = (maxLength, description) => Object.freeze({ kind: "text", maxLength, description });
const optional = (spec) => Object.freeze({ ...spec, optional: true });

function checkValue(spec, value) {
  switch (spec.kind) {
    case "int":
      return Number.isInteger(value) && value >= spec.min && value <= spec.max;
    case "text":
      return typeof value === "string" && value.length >= 1 && value.length <= spec.maxLength && !value.includes("\0");
    case "boolean":
      return typeof value === "boolean";
    case "package":
      return typeof value === "string" && DEVICE_PACKAGE_RE.test(value);
    case "serial":
      return typeof value === "string" && SERIAL_RE.test(value);
    case "url":
      return typeof value === "string" && HTTPS_URL_RE.test(value);
    case "path":
      // Relative paths only. The workspace guard resolves and jails them later.
      return typeof value === "string" && value.length >= 1 && value.length <= 1024
        && !value.includes("\0") && !value.startsWith("/") && !/(^|[\\/])\.\.([\\/]|$)/.test(value);
    case "string_array":
      return Array.isArray(value) && value.length <= spec.maxItems
        && value.every((item) => typeof item === "string" && item.length <= spec.maxLength && !item.includes("\0"));
    case "object_array":
      return Array.isArray(value) && value.length >= (spec.minItems || 0) && value.length <= spec.maxItems
        && value.every(isPlainObject);
    default:
      return false;
  }
}

function checkArguments(tool, raw) {
  const args = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(args)) return { ok: false, error: "Tool arguments must be a plain object." };

  for (const key of Object.keys(args)) {
    if (!hasOwn(tool.params, key) && !tool.allowUnknownArgs) {
      return { ok: false, error: "Unexpected tool argument: " + key };
    }
  }

  const clean = {};
  for (const key of Object.keys(tool.params)) {
    const spec = tool.params[key];
    if (!hasOwn(args, key)) {
      if (spec.optional) continue;
      return { ok: false, error: "Missing tool argument: " + key };
    }
    if (!checkValue(spec, args[key])) return { ok: false, error: "Invalid value for tool argument: " + key };
    clean[key] = Array.isArray(args[key]) ? args[key].slice() : args[key];
  }

  // MCP meta-tools carry upstream fields that this project does not model. Keep them,
  // but only as a bounded copy: no prototypes, no nested functions, no giant payload.
  if (tool.allowUnknownArgs) {
    for (const key of Object.keys(args)) {
      if (hasOwn(tool.params, key)) continue;
      const value = args[key];
      if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
      clean[key] = value;
    }
    let encoded = "";
    try { encoded = JSON.stringify(clean); } catch { return { ok: false, error: "Tool arguments are not serialisable." }; }
    if (encoded.length > 32_000) return { ok: false, error: "Tool arguments are too large." };
  }

  return { ok: true, args: clean };
}

function declarationParameters(tool) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(tool.params)) {
    const type = spec.kind === "int" ? "INTEGER"
      : spec.kind === "boolean" ? "BOOLEAN"
      : spec.kind.endsWith("_array") ? "ARRAY"
      : "STRING";
    properties[key] = { type, ...(spec.description ? { description: spec.description } : {}) };
    if (spec.kind === "string_array") properties[key].items = { type: "STRING" };
    if (spec.kind === "object_array") properties[key].items = { type: "OBJECT" };
    if (!spec.optional) required.push(key);
  }
  return Object.freeze({ type: "OBJECT", properties: Object.freeze(properties), required: Object.freeze(required) });
}

function defineTool(spec) {
  const tool = {
    ...spec,
    params: Object.freeze(spec.params || {}),
    allowUnknownArgs: spec.allowUnknownArgs === true,
  };
  tool.declarationParameters = declarationParameters(tool);
  tool.validate = (args) => checkArguments(tool, args);
  return Object.freeze(tool);
}

const T = TOOL_TARGETS;

export const TOOL_REGISTRY = Object.freeze({
  // ---------- phone actions (implemented today in the browser and local agent) ----------
  "device.open_app": defineTool({
    id: "device.open_app", declaration: "device_open_app", bridgeName: "open_app",
    family: "device_action", target: T.LOCAL_BRIDGE, risk: "destructive", ownerOnly: true,
    enabled: true, description: "Open an installed Android app by its package name.",
    params: { packageName: { kind: "package", description: "Android package name, for example com.google.android.youtube" } },
  }),
  "device.screenshot": defineTool({
    id: "device.screenshot", declaration: "device_screenshot", bridgeName: "screenshot",
    family: "device_action", target: T.LOCAL_BRIDGE, risk: "sensitive_read", ownerOnly: true,
    enabled: true, description: "Take one screenshot of the phone screen.",
    params: {},
  }),
  "device.tap": defineTool({
    id: "device.tap", declaration: "device_tap", bridgeName: "tap",
    family: "device_action", target: T.LOCAL_BRIDGE, risk: "destructive", ownerOnly: true,
    enabled: true, description: "Tap one point on the phone screen.",
    params: { x: int(0, DEVICE_COORD_MAX, "Screen X coordinate in pixels"), y: int(0, DEVICE_COORD_MAX, "Screen Y coordinate in pixels") },
  }),
  "device.swipe": defineTool({
    id: "device.swipe", declaration: "device_swipe", bridgeName: "swipe",
    family: "device_action", target: T.LOCAL_BRIDGE, risk: "destructive", ownerOnly: true,
    enabled: true, description: "Swipe from one point to another over a set time.",
    params: {
      x1: int(0, DEVICE_COORD_MAX, "Start X coordinate in pixels"),
      y1: int(0, DEVICE_COORD_MAX, "Start Y coordinate in pixels"),
      x2: int(0, DEVICE_COORD_MAX, "End X coordinate in pixels"),
      y2: int(0, DEVICE_COORD_MAX, "End Y coordinate in pixels"),
      durationMs: int(DEVICE_SWIPE_MS.min, DEVICE_SWIPE_MS.max, "Swipe time in milliseconds"),
    },
  }),

  // ---------- phone reads (definitions exist; local executor lands in Phase 3) ----------
  "device.list_devices": defineTool({
    id: "device.list_devices", declaration: "device_list_devices", bridgeName: "list_devices",
    family: "device_read", target: T.LOCAL_BRIDGE, risk: "read", ownerOnly: true,
    enabled: false, description: "List Android devices connected by USB with their serials and state.",
    params: {},
  }),
  "device.info": defineTool({
    id: "device.info", declaration: "device_info", bridgeName: "device_info",
    family: "device_read", target: T.LOCAL_BRIDGE, risk: "read", ownerOnly: true,
    enabled: false, description: "Read basic device identity: manufacturer, model, Android version, build and security patch.",
    params: { serial: { kind: "serial", description: "Device serial from device.list_devices" } },
  }),
  "device.cpu": defineTool({
    id: "device.cpu", declaration: "device_cpu", bridgeName: "cpu",
    family: "device_read", target: T.LOCAL_BRIDGE, risk: "read", ownerOnly: true,
    enabled: false, description: "Read CPU core count, hardware name, architecture and recent load averages.",
    params: { serial: { kind: "serial", description: "Device serial from device.list_devices" } },
  }),
  "device.memory": defineTool({
    id: "device.memory", declaration: "device_memory", bridgeName: "memory",
    family: "device_read", target: T.LOCAL_BRIDGE, risk: "read", ownerOnly: true,
    enabled: false, description: "Read RAM and swap totals and how much RAM is available right now.",
    params: { serial: { kind: "serial", description: "Device serial from device.list_devices" } },
  }),
  "device.storage": defineTool({
    id: "device.storage", declaration: "device_storage", bridgeName: "storage",
    family: "device_read", target: T.LOCAL_BRIDGE, risk: "read", ownerOnly: true,
    enabled: false, description: "Read internal storage total, used and free space.",
    params: { serial: { kind: "serial", description: "Device serial from device.list_devices" } },
  }),
  "device.battery": defineTool({
    id: "device.battery", declaration: "device_battery", bridgeName: "battery",
    family: "device_read", target: T.LOCAL_BRIDGE, risk: "read", ownerOnly: true,
    enabled: false, description: "Read battery level, charging state, health, temperature and voltage.",
    params: { serial: { kind: "serial", description: "Device serial from device.list_devices" } },
  }),

  // ---------- Worker reads (implemented today) ----------
  "web.read": defineTool({
    id: "web.read", declaration: "OPEN_PUBLIC_WEBPAGE", target: T.WORKER, risk: "read",
    ownerOnly: true, grant: "web.read", enabled: true,
    description: "Read text from a public HTTPS webpage on the configured allowlist.",
    params: { url: { kind: "url", description: "Public HTTPS URL" } },
  }),
  "github.read": defineTool({
    id: "github.read", declaration: "GITHUB_READ", target: T.MCP, risk: "sensitive_read",
    ownerOnly: true, grant: "github.read", enabled: true,
    description: "Read GitHub repository information through connected apps. Read-only.",
    params: {},
  }),

  // ---------- Composio MCP meta-tools (implemented today; protocol work is Phase 2) ----------
  "mcp.composio.search_tools": defineTool({
    id: "mcp.composio.search_tools", declaration: "COMPOSIO_SEARCH_TOOLS", target: T.MCP,
    risk: "read", ownerOnly: true, grant: "github.read", enabled: true,
    description: "Search the connected app catalog for read-only GitHub tools.",
    allowUnknownArgs: true,
    params: {
      queries: optional({ kind: "object_array", minItems: 0, maxItems: 6, description: "Search queries" }),
    },
  }),
  "mcp.composio.get_tool_schemas": defineTool({
    id: "mcp.composio.get_tool_schemas", declaration: "COMPOSIO_GET_TOOL_SCHEMAS", target: T.MCP,
    risk: "read", ownerOnly: true, grant: "github.read", enabled: true,
    description: "Fetch input schemas for discovered GitHub tools.",
    allowUnknownArgs: true,
    params: { session_id: optional(text(200, "Composio search session id")) },
  }),
  "mcp.composio.multi_execute_tool": defineTool({
    id: "mcp.composio.multi_execute_tool", declaration: "COMPOSIO_MULTI_EXECUTE_TOOL", target: T.MCP,
    risk: "restricted", ownerOnly: true, grant: "github.read", enabled: true,
    description: "Execute discovered read-only GitHub tools. Blocked for any non-read tool.",
    allowUnknownArgs: true,
    params: {
      tools: { kind: "object_array", minItems: 1, maxItems: 50, description: "Discovered tool calls" },
      session_id: optional(text(200, "Composio search session id")),
    },
  }),
  "mcp.composio.manage_connections": defineTool({
    id: "mcp.composio.manage_connections", declaration: "COMPOSIO_MANAGE_CONNECTIONS", target: T.MCP,
    risk: "restricted", ownerOnly: true, enabled: true,
    description: "Create or inspect the owner's app connections. Setup route only.",
    allowUnknownArgs: true,
    params: {
      toolkits: optional({ kind: "string_array", maxItems: 20, maxLength: 64 }),
      reinitiate_all: optional({ kind: "boolean" }),
    },
  }),

  // ---------- workspace (definitions only; executor and guard land in Phases 6-7) ----------
  "workspace.list_dir": defineTool({
    id: "workspace.list_dir", declaration: "workspace_list_dir", target: T.LOCAL_BRIDGE,
    risk: "read", ownerOnly: true, enabled: false,
    description: "List files in the configured workspace folder.",
    params: { path: { kind: "path", description: "Relative folder path" } },
  }),
  "workspace.read_file": defineTool({
    id: "workspace.read_file", declaration: "workspace_read_file", target: T.LOCAL_BRIDGE,
    risk: "sensitive_read", ownerOnly: true, enabled: false,
    description: "Read one text file inside the configured workspace folder.",
    params: {
      path: { kind: "path", description: "Relative file path" },
      maxBytes: optional(int(1, 200_000, "Maximum bytes to read")),
    },
  }),
  "workspace.write_file": defineTool({
    id: "workspace.write_file", declaration: "workspace_write_file", target: T.LOCAL_BRIDGE,
    risk: "destructive", ownerOnly: true, enabled: false,
    description: "Write one text file inside the configured workspace folder.",
    params: {
      path: { kind: "path", description: "Relative file path" },
      content: text(200_000, "File text"),
    },
  }),
  "workspace.run_command": defineTool({
    id: "workspace.run_command", declaration: "workspace_run_command", target: T.LOCAL_BRIDGE,
    risk: "restricted", ownerOnly: true, enabled: false,
    description: "Run one allowlisted program with an argument array. No shell.",
    params: {
      program: text(64, "Program name from the local allowlist"),
      args: { kind: "string_array", maxItems: 64, maxLength: 500 },
      cwd: optional({ kind: "path", description: "Relative working folder" }),
    },
  }),
});

export const TOOL_IDS = Object.freeze(Object.keys(TOOL_REGISTRY));

export const DEVICE_ACTION_TOOL_IDS = Object.freeze(TOOL_IDS.filter((id) => TOOL_REGISTRY[id].family === "device_action"));
export const DEVICE_READ_TOOL_IDS = Object.freeze(TOOL_IDS.filter((id) => TOOL_REGISTRY[id].family === "device_read"));

export function getTool(toolId) {
  if (typeof toolId !== "string" || !hasOwn(TOOL_REGISTRY, toolId)) return null;
  return TOOL_REGISTRY[toolId];
}

export function isKnownTool(toolId) {
  return getTool(toolId) !== null;
}

// Checks one model-requested call. The returned args are the only ones an executor
// may use. A risk value on the call is never read here.
export function validateToolCall(toolId, args) {
  const tool = getTool(toolId);
  if (!tool) return { ok: false, error: "Unknown tool." };
  const checked = tool.validate(args);
  if (!checked.ok) return { ok: false, error: checked.error };
  return { ok: true, toolId: tool.id, risk: tool.risk, args: checked.args };
}

// Gemini function declarations for a set of tools. Defaults to every enabled tool.
export function toolDeclarations(toolIds = TOOL_IDS.filter((id) => TOOL_REGISTRY[id].enabled)) {
  return toolIds.map((toolId) => {
    const tool = getTool(toolId);
    if (!tool) throw new Error("Unknown tool id: " + toolId);
    return Object.freeze({
      name: tool.declaration,
      description: tool.description,
      parameters: tool.declarationParameters,
    });
  });
}

// The browser keeps its own copy of the device contract because this project has no
// build step. This manifest and tests/unified-contract-parity.test.mjs keep the copies
// equal until a shared module can be loaded directly.
export function browserToolManifest() {
  const actions = DEVICE_ACTION_TOOL_IDS.map((id) => {
    const tool = TOOL_REGISTRY[id];
    return Object.freeze({
      id: tool.id,
      name: tool.declaration,
      bridgeName: tool.bridgeName,
      args: Object.freeze(Object.keys(tool.params)),
    });
  });
  return Object.freeze({
    actions: Object.freeze(actions),
    coordMax: DEVICE_COORD_MAX,
    swipeMs: DEVICE_SWIPE_MS,
    packagePattern: DEVICE_PACKAGE_RE.source,
  });
}
