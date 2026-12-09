// What differs on the wire between ACP v1 and v2, for what the companion reads and writes.
import { randomUUID } from "node:crypto";

/** What the `initialize` response tells about the agent. */
export interface AgentTraits {
  name?: string;
  /** Accepts `systemPrompt` on session lifecycle requests. */
  systemPrompt: boolean;
  /** Launches stdio MCP servers (implicit in v1, a capability in v2). */
  stdioMcp: boolean;
}

export interface Dialect {
  negotiate(init: any): AgentTraits;
  /** How turns go. `prompt`: the `session/prompt` request is the user message and opens the turn,
   * its response closes it. `state`: user messages open anchor turns (live `user_message` or the
   * prompt's ack), `state_update` bounds the foreground work. */
  turnsBy: "prompt" | "state";
  /** A tool call is also created by the first `tool_call_update` for its id. */
  upsertsToolCalls: boolean;
  mcpServer(name: string, command: string, args: string[]): object;
  /** Lifecycle requests that carry `mcpServers`. */
  lifecycle: readonly string[];
  /** This lifecycle request asks the agent to replay the history. */
  replays(method: string, params: any): boolean;
  /** A complete agent message holding this text. */
  agentMessage(text: string): object;
  /** The tool call a permission request is about. */
  permissionToolCall(params: any): any;
}

export const V1: Dialect = {
  negotiate: (init) => ({
    name: init?.agentInfo?.name,
    systemPrompt: Boolean(init?.agentCapabilities?.sessionCapabilities?.systemPrompt),
    stdioMcp: true,
  }),
  turnsBy: "prompt",
  upsertsToolCalls: false,
  mcpServer: (name, command, args) => ({ name, command, args, env: [] }),
  lifecycle: ["session/new", "session/fork", "session/load", "session/resume"],
  replays: (method) => method === "session/load",
  agentMessage: (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
  permissionToolCall: (params) => params?.toolCall,
};

export const V2: Dialect = {
  negotiate: (init) => ({
    name: init?.info?.name,
    systemPrompt: Boolean(init?.capabilities?.session?.systemPrompt),
    stdioMcp: Boolean(init?.capabilities?.session?.mcp?.stdio),
  }),
  turnsBy: "state",
  upsertsToolCalls: true,
  mcpServer: (name, command, args) => ({ type: "stdio", name, command, args }),
  lifecycle: ["session/new", "session/fork", "session/resume"],
  replays: (method, params) => method === "session/resume" && params?.replayFrom?.type === "start",
  // Message ids are required in v2; one whole-message upsert per sticker keeps it at its place.
  agentMessage: (text) => ({
    sessionUpdate: "agent_message",
    messageId: `acp-companion-${randomUUID()}`,
    content: [{ type: "text", text }],
  }),
  permissionToolCall: (params) => (params?.subject?.type === "tool_call" ? params.subject.toolCall : undefined),
};

export function dialectFor(protocolVersion: unknown): Dialect | undefined {
  if (protocolVersion === 1) return V1;
  if (protocolVersion === 2) return V2;
  return undefined;
}
