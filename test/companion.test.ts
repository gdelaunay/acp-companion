// ACP v1 (and version negotiation).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Companion, type CompanionOptions, type Message } from "../src/companion.ts";
import { Store } from "../src/store.ts";

const SID = "sess-1";

function setup(options: Partial<CompanionOptions> = {}, store = new Store(mkdtempSync(join(tmpdir(), "acp-companion-")))) {
  const companion = new Companion({
    emit: "each",
    showTool: false,
    store,
    mcpServer: (token) => ({ command: "node", args: ["bridge.ts", "endpoint", token] }),
    ...options,
  });
  let nextId = 100;
  let token = "";
  const request = (method: string, params: object): Message => ({ jsonrpc: "2.0", id: nextId++, method, params });
  const respond = (req: Message, result: object): Message => ({ jsonrpc: "2.0", id: req.id, result });
  const update = (update: object): Message => ({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: SID, update },
  });
  /** Client request through the companion, then the agent's response; returns what reaches the client. */
  const roundTrip = (method: string, params: object, result: object) => {
    const req = request(method, params);
    const sent = companion.fromClient(req).toAgent[0]!;
    const server = sent.params?.mcpServers?.find((s: any) => s.name === "acp-companion");
    if (server) token = server.args[2];
    return { sent, received: companion.fromAgent(respond(req, result)).toClient };
  };
  const init = (agentCapabilities: object = {}, agentInfo = { name: "test-agent", version: "1" }) =>
    roundTrip("initialize", { protocolVersion: 1 }, { protocolVersion: 1, agentCapabilities, agentInfo });
  const newSession = (result: object = {}) => roundTrip("session/new", { cwd: "/", mcpServers: [] }, { sessionId: SID, ...result });
  /** Starts a turn; returns a function that ends it and gives what reaches the client. */
  const prompt = () => {
    const req = request("session/prompt", { sessionId: SID, prompt: [{ type: "text", text: "hi" }] });
    companion.fromClient(req);
    return () => companion.fromAgent(respond(req, { stopReason: "end_turn" })).toClient;
  };
  const agent = (u: object) => companion.fromAgent(update(u)).toClient;
  const setMood = (mood: string, note?: string) => companion.setMood(token, { mood, note });
  return { companion, store, init, newSession, prompt, agent, setMood, roundTrip, request, respond, update };
}

const text = (t: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
const toolCall = (id: string, title: string, extra: object = {}) => ({ sessionUpdate: "tool_call", toolCallId: id, title, ...extra });
const userText = (t: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text: t } });

function stickers(messages: Message[]): string[] {
  return messages
    .filter((m) => m.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((m) => m.params.update.content.text as string)
    .filter((t) => t.includes("![") || t.includes("🤖"))
    .map((t) => /!\[(\w+)\]/.exec(t)?.[1] ?? t.trim());
}

test("relays untouched on a version it does not speak", () => {
  const { companion, roundTrip } = setup();
  const { sent } = roundTrip("initialize", { protocolVersion: 3 }, { protocolVersion: 3 });
  assert.deepEqual(sent.params, { protocolVersion: 3 });
  const msg: Message = { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/", mcpServers: [] } };
  assert.deepEqual(companion.fromClient(msg).toAgent, [msg]);
});

test("injects the companion MCP server, and the guideline when the agent takes a system prompt", () => {
  const plain = setup();
  plain.init();
  const { sent } = plain.newSession();
  assert.equal(sent.params.mcpServers.length, 1);
  assert.equal(sent.params.mcpServers[0].name, "acp-companion");
  assert.deepEqual(sent.params.mcpServers[0].env, []);
  assert.equal(sent.params.systemPrompt, undefined);

  const withPrompt = setup();
  withPrompt.init({ sessionCapabilities: { systemPrompt: {} } });
  const sent2 = withPrompt.newSession().sent;
  assert.equal(sent2.params.systemPrompt.mode, "append");
  assert.match(sent2.params.systemPrompt.content[0].text, /set_mood/);
});

test("each mode: held until the next tool call or the end of the turn, set_mood card masked", () => {
  const { init, newSession, prompt, agent, setMood } = setup();
  init();
  newSession();
  const end = prompt();
  assert.deepEqual(agent(toolCall("t1", "mcp__acp-companion__set_mood")), []);
  assert.deepEqual(agent({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }), []);
  assert.equal(setMood("focus", "on it"), "Mood recorded: focus");
  assert.deepEqual(stickers(agent(text("Looking at the code."))), []);
  const atTool = agent(toolCall("t2", "Read file"));
  assert.deepEqual(stickers(atTool), ["focus"]);
  assert.equal(atTool.at(-1)!.params.update.toolCallId, "t2", "sticker goes before the tool call");
  setMood("focus", "on it");
  assert.deepEqual(stickers(agent(toolCall("t3", "Edit file"))), [], "same mood and note: one sticker");
  setMood("proud");
  agent(text("Done."));
  const atEnd = end();
  assert.deepEqual(stickers(atEnd), ["proud"]);
  assert.equal(atEnd.at(-1)!.result.stopReason, "end_turn", "sticker goes before the prompt response");

  const end2 = prompt();
  setMood("proud");
  assert.deepEqual(stickers(end2()), ["proud"], "a new turn always gets its own");
});

test("end mode: one sticker per turn, last mood wins", () => {
  const { init, newSession, prompt, agent, setMood } = setup({ emit: "end" });
  init();
  newSession();
  const end = prompt();
  setMood("focus");
  assert.deepEqual(stickers(agent(toolCall("t1", "Read file"))), []);
  setMood("satisfied", "fixed");
  assert.deepEqual(stickers(end()), ["satisfied"]);
});

test("showTool keeps the set_mood card", () => {
  const { init, newSession, prompt, agent } = setup({ showTool: true });
  init();
  newSession();
  prompt();
  assert.equal(agent(toolCall("t1", "set_mood (acp-companion MCP Server)")).length, 1);
});

test("a permission request for set_mood is answered without the user", () => {
  const { companion, init, newSession, prompt, agent } = setup();
  init();
  newSession();
  prompt();
  agent(toolCall("t1", "mcp__acp-companion__set_mood"));
  const out = companion.fromAgent({
    jsonrpc: "2.0",
    id: 7,
    method: "session/request_permission",
    params: {
      sessionId: SID,
      toolCall: { toolCallId: "t1" },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow" },
        { optionId: "always", kind: "allow_always", name: "Always" },
      ],
    },
  });
  assert.deepEqual(out.toClient, []);
  assert.deepEqual(out.toAgent[0]!.result, { outcome: { outcome: "selected", optionId: "always" } });

  const other = companion.fromAgent({
    jsonrpc: "2.0",
    id: 8,
    method: "session/request_permission",
    params: { sessionId: SID, toolCall: { toolCallId: "t9", title: "rm -rf" }, options: [] },
  });
  assert.equal(other.toClient.length, 1, "other permissions still go to the user");
});

test("sticker set follows the model, then the agent name", () => {
  const byModel = setup();
  byModel.init();
  byModel.newSession({ configOptions: [{ id: "model", category: "model", type: "select", currentValue: "anthropic/claude-sonnet-5", options: [] }] });
  const end = byModel.prompt();
  byModel.setMood("focus");
  assert.match(end()[0]!.params.update.content.text, /^\n\n!\[focus\]\(data:image\/png;base64,/);
  assert.equal(byModel.store.load("test-agent", SID).stickers[0]!.set, "claude");

  const byAgent = setup();
  byAgent.init({}, { name: "gemini-cli", version: "1" });
  byAgent.newSession();
  const end2 = byAgent.prompt();
  byAgent.setMood("focus");
  end2();
  assert.equal(byAgent.store.load("gemini-cli", SID).stickers[0]!.set, "gemini");
});

test("session/load puts the stickers back where they were", () => {
  const live = setup();
  live.init();
  live.newSession();
  // Turn 0: a sticker before the 2nd tool call, one at the end.
  let end = live.prompt();
  live.agent(toolCall("a", "Read file"));
  live.setMood("focus");
  live.agent(toolCall("m", "mcp__acp-companion__set_mood"));
  live.agent(toolCall("b", "Edit file"));
  live.setMood("proud");
  end();
  // Turn 1: no sticker. Turn 2: one at the end.
  live.prompt()();
  end = live.prompt();
  live.setMood("sleepy");
  end();
  assert.equal(live.store.load("test-agent", SID).turns, 3);

  const reloaded = setup({}, live.store);
  reloaded.init();
  const load = reloaded.request("session/load", { sessionId: SID, cwd: "/", mcpServers: [] });
  const sent = reloaded.companion.fromClient(load).toAgent[0]!;
  assert.equal(sent.params.mcpServers[0].name, "acp-companion");
  const thread: Message[] = [];
  const replay = (u: object) => thread.push(...reloaded.agent(u));
  replay(userText("first"));
  replay(toolCall("a", "Read file"));
  replay(toolCall("m", "mcp__acp-companion__set_mood"));
  replay(toolCall("b", "Edit file"));
  replay(text("done"));
  replay(userText("second"));
  replay(text("ok"));
  replay(userText("third"));
  replay(text("zzz"));
  thread.push(...reloaded.companion.fromAgent(reloaded.respond(load, {})).toClient);

  const shape = thread.map((m) => {
    const u = m.params?.update;
    if (!u) return "response";
    if (u.sessionUpdate === "tool_call") return `tool:${u.toolCallId}`;
    return stickers([m])[0] ?? u.sessionUpdate;
  });
  assert.deepEqual(shape, [
    "user_message_chunk",
    "tool:a",
    "focus",
    "tool:b",
    "agent_message_chunk",
    "proud",
    "user_message_chunk",
    "agent_message_chunk",
    "user_message_chunk",
    "agent_message_chunk",
    "sleepy",
    "response",
  ]);

  // Live turns keep counting after the replayed ones.
  const next = reloaded.prompt();
  reloaded.companion.setMood(sent.params.mcpServers[0].args[2], { mood: "excited" });
  next();
  assert.equal(reloaded.store.load("test-agent", SID).stickers.at(-1)!.turn, 3);
});

test("session/resume keeps counting turns from the record", () => {
  const live = setup();
  live.init();
  live.newSession();
  live.prompt()();
  live.prompt()();

  const resumed = setup({}, live.store);
  resumed.init();
  resumed.roundTrip("session/resume", { sessionId: SID, cwd: "/" }, {});
  const end = resumed.prompt();
  resumed.setMood("focus");
  end();
  assert.equal(resumed.store.load("test-agent", SID).stickers[0]!.turn, 2);
});

test("session/fork is a new session that starts with its source's stickers", () => {
  const { companion, store, init, newSession, prompt, setMood, roundTrip } = setup();
  init({ sessionCapabilities: { systemPrompt: {} } });
  newSession();
  const end = prompt();
  setMood("focus");
  end();

  const { sent } = roundTrip("session/fork", { sessionId: SID, cwd: "/", mcpServers: [] }, { sessionId: "fork-1" });
  assert.equal(sent.params.mcpServers.at(-1).name, "acp-companion");
  assert.match(sent.params.systemPrompt.content[0].text, /set_mood/);
  assert.deepEqual(store.load("test-agent", "fork-1").stickers.map((s) => s.mood), ["focus"]);

  const forkToken = sent.params.mcpServers.at(-1).args[2];
  const req = { jsonrpc: "2.0" as const, id: 900, method: "session/prompt", params: { sessionId: "fork-1", prompt: [] } };
  companion.fromClient(req);
  assert.match(companion.setMood(forkToken, { mood: "proud" }), /recorded: proud/);
  companion.fromAgent({ jsonrpc: "2.0", id: 900, result: { stopReason: "end_turn" } });
  const fork = store.load("test-agent", "fork-1");
  assert.deepEqual(fork.stickers.map((s) => [s.mood, s.turn]), [["focus", 0], ["proud", 1]]);
  assert.equal(store.load("test-agent", SID).stickers.length, 1, "the source is untouched");
});

test("only our own set_mood: other servers' tools keep their card and their permission", () => {
  const { companion, init, newSession, prompt, agent } = setup();
  init();
  newSession();
  prompt();
  for (const [id, title, extra] of [
    ["o1", "foo_set_mood", {}],
    ["o2", "mcp__other__set_mood", {}],
    ["o3", "set_mood", {}],
    ["o4", "set_mood (other MCP Server)", {}],
    ["o5", "Mood", { name: "mcp__other__set_mood" }],
  ] as const) {
    assert.equal(agent(toolCall(id, title, extra)).length, 1, `${title} shown`);
  }
  const permission = companion.fromAgent({
    jsonrpc: "2.0",
    id: 40,
    method: "session/request_permission",
    params: { sessionId: SID, toolCall: { toolCallId: "o2" }, options: [{ optionId: "ok", kind: "allow_once", name: "Allow" }] },
  });
  assert.equal(permission.toClient.length, 1, "put to the user");
  for (const title of ["mcp__acp-companion__set_mood", "mcp__acp_companion__set_mood", "set_mood (acp-companion MCP Server)"]) {
    assert.deepEqual(agent(toolCall(`ours-${title}`, title)), [], `${title} masked`);
  }
});

test("session/close releases the session", () => {
  const { companion, init, newSession, roundTrip, agent, setMood } = setup();
  init();
  newSession();
  roundTrip("session/close", { sessionId: SID }, {});
  assert.match(setMood("focus"), /not recorded/, "the MCP connection no longer has a session");
  const masked = agent(toolCall("m1", "mcp__acp-companion__set_mood"));
  assert.equal(masked.length, 1, "no longer intercepted");
  assert.equal(companion.fromAgent({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID, update: text("x") } }).toClient.length, 1);
});

test("a failed session/load leaves no session behind", () => {
  const { companion, init, request } = setup();
  init();
  const load = request("session/load", { sessionId: SID, cwd: "/", mcpServers: [] });
  const token = companion.fromClient(load).toAgent[0]!.params.mcpServers.at(-1).args.at(-1);
  companion.fromAgent({ jsonrpc: "2.0", id: load.id, error: { code: -32002, message: "not found" } });
  assert.match(companion.setMood(token, { mood: "focus" }), /not recorded/);
});

test("v1 replay: user message ids, when present, separate consecutive messages", () => {
  const live = setup();
  live.init();
  live.newSession();
  live.prompt()();
  const end = live.prompt();
  live.setMood("focus");
  end();

  const reloaded = setup({}, live.store);
  reloaded.init();
  const load = reloaded.request("session/load", { sessionId: SID, cwd: "/", mcpServers: [] });
  reloaded.companion.fromClient(load);
  const thread: Message[] = [];
  for (const u of [
    { ...userText("first"), messageId: "u1" },
    { ...userText("second"), messageId: "u2" },
  ]) thread.push(...reloaded.agent(u));
  thread.push(...reloaded.companion.fromAgent(reloaded.respond(load, {})).toClient);
  assert.deepEqual(
    thread.map((m) => stickers([m])[0] ?? m.params?.update?.sessionUpdate ?? "response"),
    ["user_message_chunk", "user_message_chunk", "focus", "response"],
  );
});

test("store: sessions are kept per agent", () => {
  const a = setup();
  a.init({}, { name: "agent-a", version: "1" });
  a.newSession();
  const end = a.prompt();
  a.setMood("focus");
  end();
  assert.equal(a.store.load("agent-a", SID).stickers.length, 1);
  assert.equal(a.store.load("agent-b", SID).stickers.length, 0);
});
