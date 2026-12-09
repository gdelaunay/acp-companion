// Stickers emitted per session, with where they went, so that a reloaded thread gets them back.
// Best effort: any I/O error means no stickers on reload, never a broken flow.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMood, type Mood } from "./mood.ts";

/** Where a sticker went in its turn: before the n-th tool call (set_mood excluded), or at the end. */
export type Anchor = number | "end";

export interface PlacedSticker {
  turn: number;
  at: Anchor;
  mood: Mood;
  note?: string;
  set: string;
}

export interface SessionRecord {
  /** User messages so far, so that a resumed session keeps counting from there. */
  turns: number;
  stickers: PlacedSticker[];
}

export class Store {
  private readonly dir: string;
  /** Records to write, by file: written once the current message is relayed, kept on failure. */
  private readonly unsaved = new Map<string, SessionRecord>();

  constructor(home: string) {
    this.dir = join(home, "sessions");
  }

  /** One folder per agent: session ids are only unique within an agent. */
  private file(agent: string | undefined, sessionId: string): string {
    return join(this.dir, encodeURIComponent(agent ?? "unknown-agent"), `${encodeURIComponent(sessionId)}.json`);
  }

  load(agent: string | undefined, sessionId: string): SessionRecord {
    this.flush();
    try {
      const data = JSON.parse(readFileSync(this.file(agent, sessionId), "utf8"));
      const stickers = Array.isArray(data.stickers) ? data.stickers.filter(isPlaced) : [];
      return { turns: Number.isInteger(data.turns) ? data.turns : 0, stickers };
    } catch {
      return { turns: 0, stickers: [] };
    }
  }

  save(agent: string | undefined, sessionId: string, record: SessionRecord): void {
    if (this.unsaved.size === 0) setImmediate(() => this.flush());
    this.unsaved.set(this.file(agent, sessionId), record);
  }

  /** Writes what is unsaved. Also call it before exiting. */
  flush(): void {
    for (const [file, record] of this.unsaved) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`; // synchronous writes: one at a time per process
        writeFileSync(tmp, JSON.stringify(record));
        renameSync(tmp, file);
        this.unsaved.delete(file);
      } catch (error) {
        // Kept for the next write (Windows: the file may be briefly locked, by an antivirus…).
        console.error(`acp-companion: could not save ${file}:`, error);
      }
    }
  }
}

function isPlaced(value: unknown): value is PlacedSticker {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  return (
    Number.isInteger(s.turn) &&
    (s.at === "end" || Number.isInteger(s.at)) &&
    isMood(s.mood) &&
    typeof s.set === "string" &&
    (s.note === undefined || typeof s.note === "string")
  );
}
