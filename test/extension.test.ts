// Contract test: the extension as a real process, the test playing the client on both ports
// (stdio for the client port, ACP_EXTENSION_AGENT_PORT for the agent port), and launching the
// injected MCP server the way an agent would.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { localEndpoint } from "../src/ipc.ts";

// ACP_COMPANION_MAIN runs the contract against another build, such as an installed package.
const MAIN = process.env.ACP_COMPANION_MAIN ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** JSON lines in, JSON lines out, with a timeout on reads. */
class Peer {
  private queue: any[] = [];
  private waiters: Array<(m: any) => void> = [];
  private readonly output: Writable;

  constructor(input: Readable, output: Writable) {
    this.output = output;
    createInterface({ input }).on("line", (line) => {
      if (!line.trim()) return;
      const message = JSON.parse(line);
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
  }

  send(message: object): void {
    this.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  next(): Promise<any> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a message")), 5000);
      this.waiters.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
  }
}

const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill()));

async function start(env: Record<string, string> = {}) {
  const endpoint = localEndpoint("acp-companion-test").path;
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  const agentSocket = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, ACP_EXTENSION_AGENT_PORT: endpoint, ACP_COMPANION_HOME: mkdtempSync(join(tmpdir(), "acp-companion-")), ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  const socket = await agentSocket;
  server.close();
  return { child, agentSocket: socket, client: new Peer(child.stdout!, child.stdin!), agent: new Peer(socket, socket) };
}

test("end to end, ACP v1: MCP set_mood through the bridge, sticker before the next tool call", async () => {
  const { child, client, agent } = await start();

  client.send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  assert.equal((await agent.next()).method, "initialize");
  agent.send({ id: 1, result: { protocolVersion: 1, agentInfo: { name: "claude-agent-acp", version: "1" } } });
  assert.equal((await client.next()).result.protocolVersion, 1);

  client.send({ id: 2, method: "session/new", params: { cwd: "/", mcpServers: [] } });
  const newSession = await agent.next();
  const server = newSession.params.mcpServers.find((s: any) => s.name === "acp-companion");
  assert.ok(server, "companion MCP server injected");
  agent.send({ id: 2, result: { sessionId: "s1" } });
  assert.equal((await client.next()).result.sessionId, "s1");

  // The agent launches the MCP server it was given.
  const mcpProcess = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
  children.push(mcpProcess);
  const mcp = new Peer(mcpProcess.stdout!, mcpProcess.stdin!);
  mcp.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal((await mcp.next()).result.serverInfo.name, "acp-companion");
  mcp.send({ method: "notifications/initialized" });
  mcp.send({ id: 2, method: "tools/list" });
  assert.deepEqual((await mcp.next()).result.tools.map((t: any) => t.name), ["set_mood"]);

  client.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "go" }] } });
  assert.equal((await agent.next()).method, "session/prompt");

  const update = (u: object) => agent.send({ method: "session/update", params: { sessionId: "s1", update: u } });
  update({ sessionUpdate: "tool_call", toolCallId: "m1", title: "mcp__acp-companion__set_mood" });
  mcp.send({ id: 3, method: "tools/call", params: { name: "set_mood", arguments: { mood: "excited", note: "found it" } } });
  assert.equal((await mcp.next()).result.content[0].text, "Mood recorded: excited");
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found the bug." } });
  update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit file" });

  assert.equal((await client.next()).params.update.content.text, "Found the bug.", "set_mood card masked");
  const sticker = (await client.next()).params.update.content.text;
  assert.match(sticker, /!\[excited\]\(data:image\/png;base64,.+\)\n\*found it\*/);
  assert.equal((await client.next()).params.update.toolCallId, "t1");

  // Anything else is relayed untouched, both ways.
  agent.send({ id: 50, method: "_zed/custom", params: { x: 1 } });
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 50, method: "_zed/custom", params: { x: 1 } });
  client.send({ id: 50, result: { ok: true } });
  assert.deepEqual(await agent.next(), { jsonrpc: "2.0", id: 50, result: { ok: true } });

  agent.send({ id: 3, result: { stopReason: "end_turn" } });
  assert.equal((await client.next()).result.stopReason, "end_turn");

  mcpProcess.stdin!.end();
  child.stdin!.end();
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 0, "exits when the client port closes");
});

test("end to end, ACP v2: sticker as an agent message before the idle state", async () => {
  const { child, client, agent } = await start();

  client.send({ id: 1, method: "initialize", params: { protocolVersion: 2, info: { name: "c", version: "1" }, capabilities: {} } });
  await agent.next();
  agent.send({ id: 1, result: { protocolVersion: 2, info: { name: "claude-agent-acp", version: "1" }, capabilities: { session: { mcp: { stdio: {} } } } } });
  await client.next();

  client.send({ id: 2, method: "session/new", params: { cwd: "/" } });
  const server = (await agent.next()).params.mcpServers[0];
  assert.equal(server.type, "stdio");
  agent.send({ id: 2, result: { sessionId: "s2" } });
  await client.next();

  const mcpProcess = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
  children.push(mcpProcess);
  const mcp = new Peer(mcpProcess.stdout!, mcpProcess.stdin!);
  mcp.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  await mcp.next();

  client.send({ id: 3, method: "session/prompt", params: { sessionId: "s2", prompt: [{ type: "text", text: "go" }] } });
  await agent.next();
  agent.send({ id: 3, result: { messageId: "u1" } });
  assert.equal((await client.next()).result.messageId, "u1");

  const update = (u: object) => agent.send({ method: "session/update", params: { sessionId: "s2", update: u } });
  update({ sessionUpdate: "state_update", state: "running" });
  assert.equal((await client.next()).params.update.state, "running");
  update({ sessionUpdate: "tool_call_update", toolCallId: "m1", name: "mcp__acp-companion__set_mood", title: "set_mood", status: "pending" });
  mcp.send({ id: 2, method: "tools/call", params: { name: "set_mood", arguments: { mood: "proud" } } });
  await mcp.next();
  update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });

  const sticker = (await client.next()).params.update;
  assert.equal(sticker.sessionUpdate, "agent_message");
  assert.match(sticker.content[0].text, /!\[proud\]\(data:image\/png;base64,/);
  assert.equal((await client.next()).params.update.state, "idle", "set_mood card masked, sticker before idle");

  mcpProcess.stdin!.end();
  child.stdin!.end();
  assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 0);
});

test("fail-open: without its MCP server, everything is relayed untouched", async () => {
  const taken = localEndpoint("acp-companion-taken").path;
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(taken, resolve));
  const { child, client, agent } = await start({ ACP_COMPANION_MCP_ENDPOINT: taken });
  client.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
  await agent.next();
  agent.send({ id: 1, result: { protocolVersion: 1 } });
  await client.next();
  client.send({ id: 2, method: "session/new", params: { cwd: "/", mcpServers: [] } });
  assert.deepEqual((await agent.next()).params.mcpServers, [], "nothing injected");
  child.stdin!.end();
  await new Promise((resolve) => child.once("exit", resolve));
  blocker.close();
});

test("the extension exits when its agent port closes", async () => {
  const { child, agentSocket } = await start();
  agentSocket.end();
  assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 0);
});
