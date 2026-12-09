#!/usr/bin/env node
// acp-companion: an `intercept` ACP extension. Client port on stdio, agent port on the endpoint
// given by ACP_EXTENSION_AGENT_PORT. Fail-open: any error in the companion relays the message as is.
import { once } from "node:events";
import net from "node:net";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Companion, type Output } from "./companion.ts";
import { failOpen, relayToAgent, relayToClient } from "./failopen.ts";
import { localEndpoint } from "./ipc.ts";
import { startMcpServer } from "./mcp.ts";
import { readMessages, writeLine } from "./ndjson.ts";
import { Store } from "./store.ts";

const agentPortPath = process.env.ACP_EXTENSION_AGENT_PORT;
if (!agentPortPath) {
  console.error("acp-companion: ACP_EXTENSION_AGENT_PORT is not set");
  process.exit(1);
}

// Same extension as this file: `.ts` from the sources, `.js` once built.
const bridge = fileURLToPath(new URL(`./bridge${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
// ACP_COMPANION_MCP_ENDPOINT: for tests only, to make the MCP server fail to start.
const endpoint = process.env.ACP_COMPANION_MCP_ENDPOINT
  ? { path: process.env.ACP_COMPANION_MCP_ENDPOINT, dispose: () => {} }
  : localEndpoint("acp-companion");
process.on("exit", () => endpoint.dispose());
const mcpEndpoint = endpoint.path;

const store = new Store(process.env.ACP_COMPANION_HOME || join(homedir(), ".acp-companion"));
process.on("exit", () => store.flush());
const companion = new Companion({
  emit: process.env.ACP_COMPANION_EMIT === "end" ? "end" : "each",
  showTool: process.env.ACP_COMPANION_SHOW_TOOL === "1",
  stickerSet: process.env.ACP_COMPANION_SET || undefined,
  store,
  mcpServer: (token) => ({ command: process.execPath, args: [bridge, mcpEndpoint, token] }),
});

// Without its MCP server the companion has nothing to offer: relay everything untouched.
let mcpReady = true;
await startMcpServer(mcpEndpoint, (token, args) => companion.setMood(token, args)).catch((error) => {
  mcpReady = false;
  console.error("acp-companion: MCP server unavailable, relaying only:", error);
});

const socket = net.connect(agentPortPath);
socket.on("error", (error) => {
  console.error("acp-companion: agent port error:", error.message);
  process.exit(1);
});

const send = (out: Output) => {
  for (const m of out.toAgent) writeLine(socket, JSON.stringify(m));
  for (const m of out.toClient) writeLine(process.stdout, JSON.stringify(m));
};
const fromClient = mcpReady ? failOpen((m) => companion.fromClient(m), relayToAgent) : relayToAgent;
const fromAgent = mcpReady ? failOpen((m) => companion.fromAgent(m), relayToClient) : relayToClient;
// What is not a JSON-RPC message is not the companion's business: it goes through as is.
await Promise.race([
  readMessages(process.stdin, (m) => send(fromClient(m)), (line) => writeLine(socket, line)),
  readMessages(socket, (m) => send(fromAgent(m)), (line) => writeLine(process.stdout, line)),
]);

// One side closed: the connection is over (§10). What is still buffered goes out first.
await new Promise<void>((resolve) => socket.end(resolve));
if (process.stdout.writableLength > 0) await once(process.stdout, "drain");
process.exit(0);
