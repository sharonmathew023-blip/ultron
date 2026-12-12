// ULTRON local device agent: entry point.
// Run on the computer that has the phone on USB:
//   ULTRON_AGENT_TOKEN=<32+ random characters> node device-agent/server.js
// Optional: ULTRON_AGENT_PORT (default 8765), ULTRON_DEVICE_SERIAL, ADB_PATH.
// The server listens on 127.0.0.1 only. It never accepts a command from the network.

import { createDeviceAgent, DEFAULT_ORIGINS } from "./agent.js";
import { createAdbExec } from "./adb.js";

const token = process.env.ULTRON_AGENT_TOKEN || "";
const port = Number(process.env.ULTRON_AGENT_PORT || 8765);
const serial = process.env.ULTRON_DEVICE_SERIAL || "";
const origins = (process.env.ULTRON_AGENT_ORIGINS || DEFAULT_ORIGINS.join(","))
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("ULTRON_AGENT_PORT must be a port number.");
  process.exit(1);
}

let server;
try {
  server = createDeviceAgent({ exec: createAdbExec({ timeoutMs: 20_000 }), token, origins, serial });
} catch (error) {
  console.error("Device agent did not start: " + error.message);
  console.error("Set ULTRON_AGENT_TOKEN to at least 32 random characters.");
  process.exit(1);
}

server.listen(port, "127.0.0.1", () => {
  console.log("ULTRON device agent listening on http://127.0.0.1:" + port);
  console.log("Allowed origins: " + origins.join(", "));
  if (serial) console.log("Target device serial: " + serial);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
