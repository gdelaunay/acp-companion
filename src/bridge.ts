// The `acp-companion` MCP server as the agent sees it: a stdio process that pipes to the instance.
// Usage: bridge.ts <endpoint> <token>. The first line sent is the token, which ties this MCP
// connection to its ACP session.
import net from "node:net";

const [endpoint, token] = process.argv.slice(2);
if (!endpoint || !token) {
  console.error("usage: bridge.ts <endpoint> <token>");
  process.exit(2);
}

const socket = net.connect(endpoint, () => {
  socket.write(`${token}\n`);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on("error", (error) => {
  console.error("acp-companion bridge:", error.message);
  process.exit(1);
});
socket.on("close", () => process.exit(0));
process.stdin.on("end", () => socket.end());
