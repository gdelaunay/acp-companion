// Minimal MCP server (tools only) serving set_mood, reached by the agent through bridge.ts.
import { readFileSync } from "node:fs";
import net from "node:net";
import { createInterface } from "node:readline";
import { MAX_NOTE, MOODS } from "./mood.ts";

/** Prefixed, to stay clear of a user's own servers and to let the tool be told apart from others. */
export const SERVER_NAME = "acp-companion";
export const TOOL_NAME = "set_mood";

/** In the tool description, and in the system prompt when the agent takes one. */
export const GUIDELINE =
  "Call set_mood when the work shifts how you feel — a discovery in the code, a bug, a dead end, a fix that lands — or when the turn is just talking.";

const TOOL = {
  name: TOOL_NAME,
  // Claude Code defers MCP tools behind its tool search: this one must be in view to be called unasked.
  _meta: { "anthropic/alwaysLoad": true },
  description: `Record how you currently feel about the task. Each call shows a sticker in the reply. Call it when your mood changes. ${GUIDELINE}`,
  inputSchema: {
    type: "object",
    properties: {
      mood: { type: "string", enum: MOODS },
      note: {
        type: "string",
        description: `A short caption under the sticker (max ${MAX_NOTE} chars) — the reason, a remark, a quip.`,
      },
    },
    required: ["mood"],
  },
};

/** Called for each set_mood call; returns the tool's text result. */
export type SetMoodHandler = (token: string, args: Record<string, unknown>) => string;

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any };

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

export function startMcpServer(endpoint: string, onSetMood: SetMoodHandler): Promise<net.Server> {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let token: string | undefined;
    const send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
    createInterface({ input: socket }).on("line", (line) => {
      if (token === undefined) {
        token = line.trim();
        return;
      }
      let message: Rpc;
      try {
        message = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (message.id === undefined || message.id === null || !message.method) return; // notifications, responses
      const reply = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
      switch (message.method) {
        case "initialize":
          return reply({
            protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version },
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: [TOOL] });
        case "tools/call": {
          if (message.params?.name !== TOOL_NAME) {
            return reply({ content: [{ type: "text", text: `Unknown tool: ${message.params?.name}` }], isError: true });
          }
          let text: string;
          try {
            text = onSetMood(token, message.params?.arguments ?? {});
          } catch (error) {
            text = `set_mood failed: ${(error as Error).message}`;
          }
          return reply({ content: [{ type: "text", text }] });
        }
        default:
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
