// Sticker resolution: model -> set, mood -> PNG -> data URL. Sets live in stickers/<set>/<mood>.png.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { moodLabel, type Mood } from "./mood.ts";

const ROOT = new URL("../stickers/", import.meta.url);

/** Fallback mascot, used when no family matches. */
export const DEFAULT_SET = "pi";

/** Set -> family words, in matching order. A word only counts when it opens a segment (start of
 * the name, or after `-`, `.`, `~`…): `llama3-3` is Llama, `MiniMaxAI` is not xAI, `ministral` is
 * not Mistral. */
const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = Object.entries({
  claude: ["claude"],
  grok: ["grok", "xai"],
  openai: ["gpt", "openai", "codex"],
  gemini: ["gemini"],
  deepseek: ["deepseek"],
  qwen: ["qwen"],
  glm: ["glm", "zhipu", "chatglm"],
  kimi: ["kimi"],
  liquid: ["lfm", "liquid"],
  mistral: ["mistral", "mixtral", "codestral", "devstral", "pixtral"],
  llama: ["llama", "meta"],
  muse: ["muse"],
  minimax: ["minimax"],
}).map(([set, words]) => [new RegExp(`(^|[^a-z0-9])(${words.join("|")})`), set] as const);

/** Gateway ids are `vendor/model`: the model's own name is what comes after the last `/`. */
function familyName(id: string): string {
  return id.toLowerCase().split("/").pop()!;
}

/** The route the model is reached through: the vendor in front of the last `/`. Only consulted
 * when the name says nothing (`openai/o3`), never ahead of it (`qwen-token-plan/glm-5.3` is glm). */
function routeName(id: string): string {
  const lower = id.toLowerCase();
  const at = lower.lastIndexOf("/");
  return at < 0 ? "" : lower.slice(0, at);
}

/** Set to show: the first candidate (model id, then agent name) whose name or route names a
 * family, else the fallback mascot. */
export function stickerSet(...candidates: Array<string | undefined>): string {
  for (const id of candidates) {
    if (!id) continue;
    for (const pass of [familyName(id), routeName(id)]) {
      for (const [pattern, set] of FAMILIES) if (pattern.test(pass)) return set;
    }
  }
  return DEFAULT_SET;
}

const cache = new Map<string, string | null>();

/** `data:image/png;base64,…` for this set and mood, or undefined when the PNG is missing. */
export function stickerDataUrl(mood: Mood, set: string): string | undefined {
  const key = `${set}/${mood}`;
  if (!cache.has(key)) {
    try {
      const file = fileURLToPath(new URL(`${encodeURIComponent(set)}/${mood}.png`, ROOT));
      cache.set(key, `data:image/png;base64,${readFileSync(file).toString("base64")}`);
    } catch {
      cache.set(key, null);
    }
  }
  return cache.get(key) ?? undefined;
}

/** Transcript payload: the sticker, then its note in italic on the next line. The leading blank
 * line keeps it out of a fence the answer may have left open, the trailing one keeps the next
 * chunk off the note; the alt text is what shows if the client fails to render the image.
 * A missing PNG falls back to text. */
export function stickerMessage(mood: Mood, set: string, note?: string): string {
  const dataUrl = stickerDataUrl(mood, set);
  if (!dataUrl) return `\n\n🤖 ${note ? `${moodLabel(mood)} · *${note}*` : moodLabel(mood)}\n\n`;
  const footer = note ? `\n*${note}*` : "";
  return `\n\n![${mood}](${dataUrl})${footer}\n\n`;
}
