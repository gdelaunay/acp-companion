// Moods and note sanitizing.

export const MOODS = [
  "focus",
  "satisfied",
  "angry",
  "confused",
  "tired",
  "stuck",
  "excited",
  "sad",
  "sleepy",
  "proud",
] as const;
export type Mood = (typeof MOODS)[number];

export const moodLabel = (mood: Mood) => mood[0]!.toUpperCase() + mood.slice(1);

export const MAX_NOTE = 48;

export interface MoodState {
  mood: Mood;
  note?: string;
}

export function isMood(value: unknown): value is Mood {
  return typeof value === "string" && (MOODS as readonly string[]).includes(value);
}

/** Single line, no image or fence injection, no emphasis markers, capped length. */
export function sanitizeNote(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const oneLine = raw
    .replace(/!\[/g, "!")
    .replace(/[`*_]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return undefined;
  const chars = Array.from(oneLine); // code points: an emoji is never cut in half
  return chars.length > MAX_NOTE ? `${chars.slice(0, MAX_NOTE - 1).join("")}…` : oneLine;
}
