// ACP v2: turns bounded by state_update, tool calls created by their first tool_call_update,
// session/resume with replay ending at replay_complete.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Companion, type CompanionOptions, type Message } from "../src/companion.ts";
import { Store } from "../src/store.ts";

const SID = "sess-2";
const STDIO = { session: { mcp: { stdio: {} } } };

function setup(options: Partial<CompanionOptions> = {}, store = new Store(mkdtempSync(join(tmpdir(), "acp-companion-")))) {
  const companion = new Companion({
    emit: "each",
    showTool: false,
    store,
    mcpServer: (token) => ({ command: "/usr/bin/node", args: ["bridge.ts", "endpoint", token] }),
    ...options,
  });
  let nextId = 1;
  let token = "";
  let messageId = 0;
  const request = (method: string, params: object): Message => ({ jsonrpc: "2.0", id: nextId++, method, params });
  const respond = (req: Message, result: object): Message => ({ jsonrpc: "2.0", id: req.id, result });
  const roundTrip = (method: string, params: object, result: object, updates: object[] = []) => {
    const req = request(method, params);
    const sent = companion.fromClient(req).toAgent[0]!;
    const server = sent.params?.mcpServers?.find((s: any) => s.name === "acp-companion");
    if (server) token = server.args[2];
    const received = updates.flatMap((u) => agent(u));
    received.push(...companion.fromAgent(respond(req, result)).toClient);
    return { sent, received };
  };
  const agent = (update: object) =>
    companion.fromAgent({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID, update } }).toClient;
  const init = (capabilities: object = STDIO, info = { name: "test-agent", version: "1" }) =>
    roundTrip("initialize", { protocolVersion: 2, info: { name: "c", version: "1" }, capabilities: {} }, { protocolVersion: 2, info, capabilities });
  const newSession = (result: object = {}) => roundTrip("session/new", { cwd: "/" }, { sessionId: SID, ...result });
  /** A prompt, as v2 runs it: ack with the user message id, then running ... idle. */
  const prompt = () => {
    const id = `user-${++messageId}`;
    roundTrip("session/prompt", { sessionId: SID, prompt: [{ type: "text", text: "hi" }] }, { messageId: id }, [
      { sessionUpdate: "user_message", messageId: id, content: [{ type: "text", text: "hi" }] },
      { sessionUpdate: "state_update", state: "running" },
    ]);
    return () => agent({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  };
  const setMood = (mood: string, note?: string) => companion.setMood(token, { mood, note });
  return { companion, store, init, newSession, prompt, agent, setMood, roundTrip, request, respond, token: () => token };
}

const text = (t: string, messageId = "a1") => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: t } });
const toolCall = (id: string, title: string, extra: object = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: id, title, status: "pending", ...extra });

function stickers(messages: Message[]): string[] {
  return messages
    .filter((m) => m.params?.update?.sessionUpdate === "agent_message")
    .map((m) => /!\[(\w+)\]/.exec(m.params.update.content[0].text)?.[1] ?? "?");
}

test("v2: injects a typed stdio server, only when the agent takes stdio MCP", () => {
  const withStdio = setup();
  withStdio.init({ session: { mcp: { stdio: {} }, systemPrompt: {} } });
  const { sent } = withStdio.newSession();
  assert.deepEqual(sent.params.mcpServers[0].type, "stdio");
  assert.equal(sent.params.mcpServers[0].name, "acp-companion");
  assert.equal(sent.params.mcpServers[0].env, undefined);
  assert.equal(sent.params.systemPrompt.mode, "append");

  const httpOnly = setup();
  httpOnly.init({ session: { mcp: { http: {} } } });
  const msg = httpOnly.request("session/new", { cwd: "/" });
  assert.deepEqual(httpOnly.companion.fromClient(msg).toAgent, [msg], "relayed untouched");
});

test("v2: held until the next tool call or idle, sticker as a whole agent message", () => {
  const { init, newSession, prompt, agent, setMood } = setup();
  init();
  newSession();
  const idle = prompt();
  assert.deepEqual(agent(toolCall("m1", "set_mood (acp-companion MCP Server)")), []);
  assert.deepEqual(agent({ sessionUpdate: "tool_call_update", toolCallId: "m1", status: "completed" }), []);
  assert.deepEqual(agent({ sessionUpdate: "tool_call_content_chunk", toolCallId: "m1", content: { type: "content", content: { type: "text", text: "ok" } } }), []);
  setMood("focus");
  assert.deepEqual(stickers(agent(text("Reading."))), []);
  const atTool = agent(toolCall("t1", "Read file"));
  assert.deepEqual(stickers(atTool), ["focus"]);
  assert.match(atTool[0]!.params.update.messageId, /^acp-companion-/);
  assert.equal(atTool.at(-1)!.params.update.toolCallId, "t1");
  setMood("proud");
  assert.deepEqual(stickers(agent({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" })), [], "a patch is not a new tool call");
  const atIdle = idle();
  assert.deepEqual(stickers(atIdle), ["proud"]);
  assert.equal(atIdle.at(-1)!.params.update.state, "idle", "sticker goes before the idle state");
});

test("v2: the prompt response is only an ack, the turn ends at idle", () => {
  const { init, newSession, roundTrip, agent, setMood } = setup();
  init();
  newSession();
  const { received } = roundTrip("session/prompt", { sessionId: SID, prompt: [] }, { messageId: "u1" }, [
    { sessionUpdate: "user_message", messageId: "u1", content: [] },
    { sessionUpdate: "state_update", state: "running" },
  ]);
  setMood("excited");
  assert.deepEqual(stickers(received), []);
  assert.deepEqual(stickers(agent(text("still working"))), []);
  assert.deepEqual(stickers(agent({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" })), ["excited"]);
});

test("v2: end mode, one sticker per foreground run", () => {
  const { init, newSession, prompt, agent, setMood } = setup({ emit: "end" });
  init();
  newSession();
  const idle = prompt();
  setMood("focus");
  assert.deepEqual(stickers(agent(toolCall("t1", "Read file"))), []);
  setMood("satisfied");
  assert.deepEqual(stickers(idle()), ["satisfied"]);
});

test("v2: permission subject for set_mood is answered without the user", () => {
  const { companion, init, newSession, prompt, agent } = setup();
  init();
  newSession();
  prompt();
  agent(toolCall("m1", "mcp__acp-companion__set_mood"));
  const out = companion.fromAgent({
    jsonrpc: "2.0",
    id: 9,
    method: "session/request_permission",
    params: {
      sessionId: SID,
      title: "Allow set_mood?",
      subject: { type: "tool_call", toolCall: { toolCallId: "m1" } },
      options: [{ optionId: "ok", kind: "allow_once", name: "Allow" }],
    },
  });
  assert.deepEqual(out.toClient, []);
  assert.deepEqual(out.toAgent[0]!.result, { outcome: { outcome: "selected", optionId: "ok" } });

  const command = companion.fromAgent({
    jsonrpc: "2.0",
    id: 10,
    method: "session/request_permission",
    params: { sessionId: SID, title: "Run?", subject: { type: "command", command: "ls", cwd: "/" }, options: [{ optionId: "ok", kind: "allow_once", name: "Allow" }] },
  });
  assert.equal(command.toClient.length, 1);
});

test("v2: sticker set from info.name", () => {
  const { init, newSession, prompt, setMood, store } = setup();
  init(STDIO, { name: "codex-acp", version: "1" });
  newSession();
  const idle = prompt();
  setMood("focus");
  idle();
  assert.equal(store.load("codex-acp", SID).stickers[0]!.set, "openai");
});

test("v2: session/resume with replay puts the stickers back, ending at replay_complete", () => {
  const live = setup();
  live.init();
  live.newSession();
  let idle = live.prompt(); // user-1
  live.agent(toolCall("a", "Read file"));
  live.setMood("focus");
  live.agent(toolCall("b", "Edit file"));
  live.setMood("proud");
  idle();
  live.prompt()(); // user-2, no sticker
  idle = live.prompt(); // user-3
  live.setMood("sleepy");
  idle();
  assert.equal(live.store.load("test-agent", SID).turns, 3);

  const back = setup({}, live.store);
  back.init();
  const thread: Message[] = [];
  const replay = (u: object) => thread.push(...back.agent(u));
  const resume = back.request("session/resume", { sessionId: SID, cwd: "/", replayFrom: { type: "start" } });
  const sent = back.companion.fromClient(resume).toAgent[0]!;
  assert.equal(sent.params.mcpServers[0].name, "acp-companion");
  replay({ sessionUpdate: "user_message", messageId: "user-1", content: [] });
  replay({ sessionUpdate: "tool_call_update", toolCallId: "a", title: "Read file", status: "completed" });
  replay({ sessionUpdate: "tool_call_update", toolCallId: "b", title: "Edit file", status: "completed" });
  replay({ sessionUpdate: "agent_message", messageId: "x1", content: [] });
  replay({ sessionUpdate: "user_message_chunk", messageId: "user-2", content: { type: "text", text: "a" } });
  replay({ sessionUpdate: "user_message_chunk", messageId: "user-2", content: { type: "text", text: "b" } });
  replay({ sessionUpdate: "user_message", messageId: "user-3", content: [] });
  replay({ sessionUpdate: "agent_message", messageId: "x3", content: [] });
  replay({ sessionUpdate: "replay_complete" });
  replay({ sessionUpdate: "state_update", state: "idle" });
  thread.push(...back.companion.fromAgent(back.respond(resume, {})).toClient);

  const shape = thread.map((m) => {
    const u = m.params?.update;
    if (!u) return "response";
    if (u.sessionUpdate === "tool_call_update") return `tool:${u.toolCallId}`;
    if (u.sessionUpdate === "agent_message" && String(u.messageId).startsWith("acp-companion-")) return stickers([m])[0];
    return u.sessionUpdate;
  });
  assert.deepEqual(shape, [
    "user_message",
    "tool:a",
    "focus",
    "tool:b",
    "agent_message",
    "proud",
    "user_message_chunk",
    "user_message_chunk",
    "user_message",
    "agent_message",
    "sleepy",
    "replay_complete",
    "state_update",
    "response",
  ]);

  // Live: a new user message starts turn 3.
  back.roundTrip("session/prompt", { sessionId: SID, prompt: [] }, { messageId: "user-4" }, [
    { sessionUpdate: "user_message", messageId: "user-4", content: [] },
    { sessionUpdate: "state_update", state: "running" },
  ]);
  back.companion.setMood(sent.params.mcpServers[0].args[2], { mood: "excited" });
  back.agent({ sessionUpdate: "state_update", state: "idle" });
  assert.equal(back.store.load("test-agent", SID).stickers.at(-1)!.turn, 3);
});

test("v2: child sessions are relayed untouched", () => {
  const { companion, init, newSession } = setup();
  init();
  newSession();
  const child: Message = {
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "child-1", update: toolCall("c1", "set_mood") },
  };
  assert.deepEqual(companion.fromAgent(child).toClient, [child]);
});

test("v2: a set_mood that overtakes the running state is kept", () => {
  const { init, newSession, roundTrip, agent, setMood } = setup();
  init();
  newSession();
  roundTrip("session/prompt", { sessionId: SID, prompt: [] }, { messageId: "u1" }, [
    { sessionUpdate: "user_message", messageId: "u1", content: [] },
  ]);
  setMood("focus"); // through MCP, before the running state reaches the extension
  agent({ sessionUpdate: "state_update", state: "running" });
  assert.deepEqual(stickers(agent(toolCall("t1", "Read file"))), ["focus"]);
});

test("v2: the prompt response's messageId starts the turn, even without a user_message update", () => {
  const { init, newSession, roundTrip, agent, setMood, store } = setup();
  init();
  newSession();
  for (const id of ["u1", "u2"]) {
    roundTrip("session/prompt", { sessionId: SID, prompt: [] }, { messageId: id }, [{ sessionUpdate: "state_update", state: "running" }]);
    setMood(id === "u1" ? "focus" : "proud");
    agent({ sessionUpdate: "state_update", state: "idle" });
  }
  assert.deepEqual(store.load("test-agent", SID).stickers.map((s) => s.turn), [0, 1]);
});
