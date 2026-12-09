// The interception logic, as a pure message transformer: each message read on a port gives the
// messages to write on each port. Speaks the version negotiated in `initialize` (v1 or v2); on any
// other version, everything is relayed untouched.
//
// Foreground work ("turn") is the scope of a sticker: v1 bounds it with the `session/prompt`
// request and response, v2 with `state_update` (active, then idle). Sticker places are anchored to
// user messages and tool calls, which both versions replay.
import { randomUUID } from "node:crypto";
import { dialectFor, type AgentTraits, type Dialect } from "./dialects.ts";
import { isMood, sanitizeNote, type MoodState } from "./mood.ts";
import { GUIDELINE, SERVER_NAME } from "./mcp.ts";
import { relayToClient as pass } from "./failopen.ts";
import { stickerMessage, stickerSet } from "./stickers.ts";
import type { Anchor, PlacedSticker, SessionRecord, Store } from "./store.ts";

export type Message = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any; result?: any; error?: any };

export interface Output {
  toAgent: Message[];
  toClient: Message[];
}

export interface CompanionOptions {
  /** `each`: a sticker per set_mood call; `end`: one per turn, last mood wins. */
  emit: "each" | "end";
  /** Keep the set_mood tool card in the thread. */
  showTool: boolean;
  /** Forces one sticker set whatever the model is. */
  stickerSet?: string;
  store: Store;
  /** How the agent launches the `acp-companion` MCP server for a given token. */
  mcpServer: (token: string) => { command: string; args: string[] };
}

interface Replay {
  /** Index of the user message being replayed, -1 before the first one. */
  turn: number;
  toolOrdinal: number;
  inUserMessage: boolean; // v1: user message chunks carry no id
  lastUserMessage?: string; // v2
  stickers: PlacedSticker[];
}

interface Session {
  id: string;
  model?: string;
  /** Anchor turn: index of the latest user message (-1: none). */
  turn: number;
  record: SessionRecord;
  /** Foreground work in progress. */
  active: boolean;
  pending?: MoodState; // each mode: mood held until the next action
  turnState?: MoodState; // end mode: last mood of the turn
  shown?: string; // mood|note of the last sticker of the turn
  /** Tool calls since the anchor turn started, set_mood excluded: the anchor of the next sticker. */
  toolOrdinal: number;
  toolCalls: Set<string>;
  setMoodCalls: Set<string>;
  userMessages: Set<string>;
  replay?: Replay;
}

interface PendingRequest {
  method: string;
  sessionId?: string;
  token?: string;
  replays?: boolean;
}

const drop = (): Output => ({ toAgent: [], toClient: [] });

export class Companion {
  private dialect?: Dialect;
  private agent: AgentTraits = { systemPrompt: false, stdioMcp: false };
  private readonly requests = new Map<string, PendingRequest>();
  private readonly sessions = new Map<string, Session>();
  private readonly tokens = new Map<string, string>(); // MCP token -> sessionId
  private readonly options: CompanionOptions;

  constructor(options: CompanionOptions) {
    this.options = options;
  }

  /** A message the client sends toward the agent. */
  fromClient(message: Message): Output {
    const out: Output = { toAgent: [message], toClient: [] };
    if (message.method === undefined || message.id === undefined || message.id === null) return out;
    const method = message.method;
    if (method === "initialize") {
      this.track(message, { method });
      return out;
    }
    const dialect = this.dialect;
    if (!dialect) return out;
    const params = message.params ?? {};
    if (dialect.lifecycle.includes(method)) {
      const replays = dialect.replays(method, params);
      const token = this.agent.stdioMcp ? randomUUID() : undefined;
      if (token) out.toAgent = [this.inject(message, token)];
      this.track(message, { method, sessionId: params.sessionId, token, replays });
      const reattaches = method !== "session/new" && method !== "session/fork";
      if (reattaches && typeof params.sessionId === "string") {
        if (token) this.tokens.set(token, params.sessionId);
        this.attach(params.sessionId, replays);
      }
      return out;
    }
    switch (method) {
      case "session/prompt": {
        this.track(message, { method, sessionId: params.sessionId });
        const session = this.sessions.get(params.sessionId);
        if (session && dialect.turnsBy === "prompt") {
          this.newAnchorTurn(session); // the prompt is the user message
          this.startTurn(session);
        }
        break;
      }
      case "session/set_config_option":
      case "session/set_model":
      case "session/close":
        this.track(message, { method, sessionId: params.sessionId });
        break;
    }
    return out;
  }

  /** A message the agent sends toward the client. */
  fromAgent(message: Message): Output {
    if (message.method === undefined) return this.onResponse(message);
    if (!this.dialect) return pass(message);
    if (message.method === "session/update") return this.onUpdate(message);
    if (message.method === "session/request_permission") return this.onPermission(message);
    return pass(message);
  }

  /** set_mood, called through the MCP server. Returns the tool result text. */
  setMood(token: string, args: Record<string, unknown>): string {
    if (!isMood(args.mood)) return `Unknown mood: ${String(args.mood)}`;
    const state: MoodState = { mood: args.mood, note: sanitizeNote(args.note) };
    const sessionId = this.tokens.get(token);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) return "No ACP session for this MCP connection: mood not recorded";
    if (this.options.emit === "end") session.turnState = state;
    else session.pending = state; // released by the next tool call or the end of the turn
    return `Mood recorded: ${state.mood}`;
  }

  private track(message: Message, request: PendingRequest): void {
    this.requests.set(JSON.stringify(message.id), request);
  }

  /** Adds the `acp-companion` MCP server and, when the agent takes one, the guideline. */
  private inject(message: Message, token: string): Message {
    const params = { ...message.params };
    const { command, args } = this.options.mcpServer(token);
    params.mcpServers = [...(params.mcpServers ?? []), this.dialect!.mcpServer(SERVER_NAME, command, args)];
    if (this.agent.systemPrompt) {
      const block = { type: "text", text: GUIDELINE };
      params.systemPrompt = params.systemPrompt
        ? { ...params.systemPrompt, content: [...(params.systemPrompt.content ?? []), block] }
        : { mode: "append", content: [block] };
    }
    return { ...message, params };
  }

  private open(sessionId: string, from = sessionId): Session {
    const record = this.options.store.load(this.agent.name, from);
    const session: Session = {
      id: sessionId,
      turn: record.turns - 1,
      record,
      active: false,
      toolOrdinal: 0,
      toolCalls: new Set(),
      setMoodCalls: new Set(),
      userMessages: new Set(),
    };
    this.sessions.set(sessionId, session);
    if (from !== sessionId) this.save(session);
    return session;
  }

  /** An existing session reattached by load or resume. */
  private attach(sessionId: string, replays: boolean): void {
    const session = this.open(sessionId);
    if (replays) session.replay = { turn: -1, toolOrdinal: 0, inUserMessage: false, stickers: [...session.record.stickers] };
  }

  private onResponse(message: Message): Output {
    const key = JSON.stringify(message.id);
    const request = this.requests.get(key);
    if (!request) return pass(message);
    this.requests.delete(key);
    const result = message.result;
    const session = request.sessionId ? this.sessions.get(request.sessionId) : undefined;
    const before: Message[] = [];
    switch (request.method) {
      case "initialize":
        this.dialect = dialectFor(result?.protocolVersion);
        if (this.dialect) this.agent = this.dialect.negotiate(result);
        if (this.dialect && !this.agent.stdioMcp) console.error("acp-companion: the agent takes no stdio MCP server, no stickers");
        break;
      case "session/new":
      case "session/fork":
        if (typeof result?.sessionId === "string") {
          if (request.token) this.tokens.set(request.token, result.sessionId);
          // A fork starts with its source's history, so with its stickers.
          const from = request.method === "session/fork" ? request.sessionId : undefined;
          this.open(result.sessionId, from).model = modelOf(result);
        }
        break;
      case "session/load":
      case "session/resume":
        // A failed reattach leaves no session behind.
        if (session && !result) {
          this.close(session.id);
          break;
        }
        if (session?.replay) before.push(...this.endReplay(session));
        if (session && result) session.model = modelOf(result) ?? session.model;
        break;
      case "session/set_config_option":
      case "session/set_model":
        if (session && result) session.model = modelOf(result) ?? session.model;
        break;
      case "session/prompt":
        if (!session) break;
        if (this.dialect!.turnsBy === "prompt") {
          if (session.active) before.push(...this.endTurn(session));
        } else if (typeof result?.messageId === "string") {
          // An ack naming the inserted user message, which starts an anchor turn even if its
          // `user_message` update were missing or late.
          this.userMessage(session, result.messageId);
        }
        break;
      case "session/close":
        if (session && result) this.close(session.id);
        break;
    }
    return { toAgent: [], toClient: [...before, message] };
  }

  private onUpdate(message: Message): Output {
    const session = this.sessions.get(message.params?.sessionId);
    const update = message.params?.update;
    if (!session || !update) return pass(message); // includes v2 child sessions
    const dialect = this.dialect!;
    const replay = session.replay;
    const kind = update.sessionUpdate;
    const isUserMessage = kind === "user_message_chunk" || kind === "user_message";
    if (replay && !isUserMessage) replay.inUserMessage = false;
    const before: Message[] = [];
    switch (kind) {
      case "tool_call":
      case "tool_call_update":
      case "tool_call_content_chunk": {
        const id = update.toolCallId;
        const created =
          kind === "tool_call" || (dialect.upsertsToolCalls && kind === "tool_call_update" && !session.toolCalls.has(id));
        if (created) session.toolCalls.add(id);
        if (session.setMoodCalls.has(id) || (kind !== "tool_call_content_chunk" && isSetMood(update))) {
          session.setMoodCalls.add(id);
          return this.options.showTool ? pass(message) : drop();
        }
        if (!created) break;
        if (replay) {
          before.push(...this.replayAt(session, replay.toolOrdinal));
          replay.toolOrdinal++;
        } else {
          // Any other tool call is the next action: the held mood goes out now, right after
          // whatever the agent said before it.
          if (session.active && this.options.emit === "each") before.push(...this.flush(session, session.toolOrdinal));
          session.toolOrdinal++;
        }
        break;
      }
      case "user_message_chunk":
      case "user_message":
        if (replay) {
          // Message ids tell user messages apart (required in v2, optional in v1); without them,
          // a run of user message chunks is one message.
          const boundary =
            typeof update.messageId === "string" ? update.messageId !== replay.lastUserMessage : !replay.inUserMessage;
          if (boundary) {
            before.push(...this.replayEndOfTurn(session));
            replay.turn++;
            replay.toolOrdinal = 0;
          }
          replay.inUserMessage = true;
          replay.lastUserMessage = update.messageId;
          if (typeof update.messageId === "string") session.userMessages.add(update.messageId);
        } else if (dialect.turnsBy === "state" && typeof update.messageId === "string") {
          this.userMessage(session, update.messageId);
        }
        break;
      case "state_update":
        if (dialect.turnsBy !== "state" || replay) break;
        if (update.state === "idle") {
          if (session.active) before.push(...this.endTurn(session));
        } else if (update.state === "running" || update.state === "requires_action") {
          if (!session.active) this.startTurn(session);
        }
        break;
      case "replay_complete":
        if (replay) before.push(...this.endReplay(session));
        break;
      case "config_option_update":
        session.model = modelOf(update) ?? session.model;
        break;
      case "current_model_update":
        if (typeof update.currentModelId === "string") session.model = update.currentModelId;
        break;
    }
    return { toAgent: [], toClient: [...before, message] };
  }

  /** set_mood is ours and harmless: never put it to the user. */
  private onPermission(message: Message): Output {
    const session = this.sessions.get(message.params?.sessionId);
    const toolCall = this.dialect!.permissionToolCall(message.params);
    if (!session || !toolCall || !(session.setMoodCalls.has(toolCall.toolCallId) || isSetMood(toolCall))) {
      return pass(message);
    }
    const options: Array<{ optionId: string; kind: string }> = message.params.options ?? [];
    const allow = options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once");
    if (!allow) return pass(message);
    return {
      toAgent: [{ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: allow.optionId } } }],
      toClient: [],
    };
  }

  /** A user message seen once, live: it starts the next anchor turn. */
  private userMessage(session: Session, messageId: string): void {
    if (session.userMessages.has(messageId)) return;
    session.userMessages.add(messageId);
    this.newAnchorTurn(session);
  }

  private newAnchorTurn(session: Session): void {
    session.turn = session.record.turns++;
    session.toolOrdinal = 0;
    this.save(session);
  }

  private save(session: Session): void {
    this.options.store.save(this.agent.name, session.id, session.record);
  }

  /** `session/close`: the session's state is released (its record stays on disk). */
  private close(sessionId: string): void {
    this.sessions.delete(sessionId);
    for (const [token, id] of this.tokens) if (id === sessionId) this.tokens.delete(token);
  }

  /** A held mood is kept: every turn end flushes it, and set_mood comes through the MCP side
   * channel, so in v2 it can overtake the `state_update` that starts its own turn. */
  private startTurn(session: Session): void {
    session.active = true;
    session.shown = undefined;
  }

  private endTurn(session: Session): Message[] {
    const out =
      this.options.emit === "end" ? this.emitOnce(session, session.turnState, "end") : this.flush(session, "end");
    session.turnState = undefined;
    session.active = false;
    return out;
  }

  /** Releases the held mood, if any. */
  private flush(session: Session, at: Anchor): Message[] {
    const state = session.pending;
    session.pending = undefined;
    return this.emitOnce(session, state, at);
  }

  /** Same mood, same note, same turn: one sticker. A new turn always gets its own. */
  private emitOnce(session: Session, state: MoodState | undefined, at: Anchor): Message[] {
    if (!state) return [];
    const key = `${state.mood}|${state.note ?? ""}`;
    if (key === session.shown) return [];
    session.shown = key;
    const set = this.options.stickerSet ?? stickerSet(session.model, this.agent.name);
    const placed: PlacedSticker = { turn: session.turn, at, ...state, set };
    session.record.stickers.push(placed);
    this.save(session);
    return [this.stickerUpdate(session.id, placed)];
  }

  private endReplay(session: Session): Message[] {
    const replay = session.replay!;
    const out = this.replayEndOfTurn(session);
    session.replay = undefined;
    session.record.turns = Math.max(session.record.turns, replay.turn + 1);
    session.turn = session.record.turns - 1;
    return out;
  }

  private replayAt(session: Session, toolOrdinal: number): Message[] {
    const replay = session.replay!;
    return this.takeReplay(replay, (s) => s.turn === replay.turn && s.at === toolOrdinal).map((s) =>
      this.stickerUpdate(session.id, s),
    );
  }

  /** Whatever is left of the turn being replayed goes at its end, unplaced anchors included. */
  private replayEndOfTurn(session: Session): Message[] {
    const replay = session.replay!;
    return this.takeReplay(replay, (s) => s.turn === replay.turn).map((s) => this.stickerUpdate(session.id, s));
  }

  private takeReplay(replay: Replay, match: (s: PlacedSticker) => boolean): PlacedSticker[] {
    const taken = replay.stickers.filter(match);
    replay.stickers = replay.stickers.filter((s) => !match(s));
    return taken;
  }

  private stickerUpdate(sessionId: string, sticker: PlacedSticker): Message {
    const text = stickerMessage(sticker.mood, sticker.set, sticker.note);
    return { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: this.dialect!.agentMessage(text) } };
  }
}

/** The current model, from the legacy `models` state or the `model` config option. */
function modelOf(source: any): string | undefined {
  const legacy = source?.models?.currentModelId;
  if (typeof legacy === "string") return legacy;
  const options: any[] = Array.isArray(source?.configOptions) ? source.configOptions : [];
  const value = options.find((o) => o?.category === "model")?.currentValue;
  return typeof value === "string" ? value : undefined;
}

/** Only our own tool: the server name must be in the tool name or title, as agents write it
 * (`mcp__acp-companion__set_mood`, `set_mood (acp-companion MCP Server)`…). Anything else is
 * left alone: its card shows and its permission goes to the user. */
const NAME = /(^|[^a-z0-9])acp[-_]companion[^a-z0-9]+set_mood$/i;
const TITLE_TOOL = /(^|[^a-z0-9])set_mood($|[^a-z0-9])/i;
const TITLE_SERVER = /(^|[^a-z0-9])acp[-_]companion($|[^a-z0-9])/i;

function isSetMood(toolCall: any): boolean {
  const names = [toolCall?.name, toolCall?._meta?.claudeCode?.toolName];
  if (names.some((n) => typeof n === "string" && NAME.test(n))) return true;
  const title = toolCall?.title;
  return typeof title === "string" && (NAME.test(title.trim()) || (TITLE_TOOL.test(title) && TITLE_SERVER.test(title)));
}
