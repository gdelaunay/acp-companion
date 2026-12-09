// Fail-open (spec §8.5): whatever goes wrong in the companion, the message is relayed as is.
import type { Message, Output } from "./companion.ts";

export const relayToAgent = (message: Message): Output => ({ toAgent: [message], toClient: [] });
export const relayToClient = (message: Message): Output => ({ toAgent: [], toClient: [message] });

export function failOpen(handle: (message: Message) => Output, relay: (message: Message) => Output) {
  return (message: Message): Output => {
    try {
      return handle(message);
    } catch (error) {
      console.error("acp-companion: relaying as is after an error:", error);
      return relay(message);
    }
  };
}
