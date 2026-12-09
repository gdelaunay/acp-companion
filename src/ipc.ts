// Local endpoints: a named pipe on Windows, a Unix socket in a private directory elsewhere.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface LocalEndpoint {
  path: string;
  /** Removes what the endpoint left on disk. */
  dispose(): void;
}

export function localEndpoint(prefix: string): LocalEndpoint {
  if (process.platform === "win32") {
    return { path: `\\\\.\\pipe\\${prefix}-${process.pid}-${randomBytes(6).toString("hex")}`, dispose: () => {} };
  }
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`)); // created 0700: reachable by the current user only
  return { path: join(dir, "mcp.sock"), dispose: () => rmSync(dir, { recursive: true, force: true }) };
}
