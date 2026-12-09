import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "../src/companion.ts";
import { failOpen, relayToAgent, relayToClient } from "../src/failopen.ts";

const message: Message = { jsonrpc: "2.0", method: "session/update", params: {} };

test("fail-open: an error in the companion relays the message as is", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const boom = () => {
    throw new Error("boom");
  };
  assert.deepEqual(failOpen(boom, relayToClient)(message), { toAgent: [], toClient: [message] });
  assert.deepEqual(failOpen(boom, relayToAgent)(message), { toAgent: [message], toClient: [] });
  assert.equal((logged.mock.calls[0]!.arguments[1] as Error).message, "boom");
});
