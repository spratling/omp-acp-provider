import { readFileSync } from "node:fs";

/**
 * The context window the plugin reports to OMP for each Kiro model: the measurements shipped with the plugin
 * (`kiro-context-defaults.json`, from Stage 0); a model not in it gets the plugin's default. See decision W1.
 *
 * The plugin doesn't learn windows from Kiro's updates: the breakdown's token counts are Kiro's own estimates, while
 * the overall percentage comes from the model's real count, so dividing one by the other gives the window times the
 * estimate's error, which varies with the content (for grok-4.7, from about 510k to 1,100k in one session).
 */

function windowsOf(value: unknown): Record<string, number> {
  const windows = (value as { windows?: unknown } | null)?.windows;
  if (typeof windows !== "object" || windows === null) return {};
  return Object.fromEntries(Object.entries(windows).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isSafeInteger(entry[1]) && entry[1] > 0));
}

/** The measured windows shipped with the plugin. */
export function seedKiroWindows(): Record<string, number> {
  try {
    return windowsOf(JSON.parse(readFileSync(new URL("./kiro-context-defaults.json", import.meta.url), "utf8")));
  } catch { return {}; }
}
