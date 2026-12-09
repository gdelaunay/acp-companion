// ACP framing: one JSON-RPC message per line.
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Message } from "./companion.ts";

/** Reads messages until the input ends. A line that is not a JSON object goes to `onInvalid`. */
export async function readMessages(input: Readable, onMessage: (m: Message) => void, onInvalid: (line: string) => void): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return onInvalid(line);
    }
    if (message && typeof message === "object" && !Array.isArray(message)) onMessage(message as Message);
    else onInvalid(line);
  });
  await once(lines, "close");
}

/** Writes one line; writing to a closed stream is a no-op. */
export function writeLine(output: Writable, line: string): void {
  if (!output.destroyed && !output.writableEnded) output.write(`${line}\n`);
}
