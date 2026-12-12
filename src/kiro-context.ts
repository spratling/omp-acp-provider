import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The context window the plugin reports to OMP for each Kiro model: a seed shipped with the plugin (the Stage 0
 * measurements), overlaid by the windows learned on this machine. OMP reads provider models only at startup, so a
 * learned value takes effect at the next start. See decision W1.
 */

/** The share of the estimated window the plugin uses: room for the estimate's error and Kiro's compaction at 80%. */
export const LEARNED_WINDOW_SHARE = 0.75;
/** A learned value within this fraction of the stored one doesn't rewrite the list or show the restart notice. */
export const WINDOW_TOLERANCE = 0.1;

export function kiroWindowsPath(agentDir: string): string {
  return join(agentDir, "acp-provider", "kiro-context-learned.json");
}

function windowsOf(value: unknown): Record<string, number> {
  const windows = (value as { windows?: unknown } | null)?.windows;
  if (typeof windows !== "object" || windows === null) return {};
  return Object.fromEntries(Object.entries(windows).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isSafeInteger(entry[1]) && entry[1] > 0));
}

function readJson(path: string | URL): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

/** The seed shipped with the plugin. */
export function seedKiroWindows(): Record<string, number> {
  return windowsOf(readJson(new URL("./kiro-context-defaults.json", import.meta.url)));
}

/** The windows learned on this machine; empty when the file is missing or unreadable. */
export function learnedKiroWindows(agentDir: string): Record<string, number> {
  return windowsOf(readJson(kiroWindowsPath(agentDir)));
}

/** The windows to report at startup: the seed, overlaid by the learned file. */
export function startupKiroWindows(agentDir: string): Map<string, number> {
  return new Map(Object.entries({ ...seedKiroWindows(), ...learnedKiroWindows(agentDir) }));
}

/** Writes one model's learned window, through a temporary file and a rename. */
export function storeLearnedKiroWindow(agentDir: string, modelId: string, window: number): void {
  const path = kiroWindowsPath(agentDir);
  const windows = { ...learnedKiroWindows(agentDir), [modelId]: window };
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ windows }, null, 2)}\n`);
  renameSync(temporary, path);
}

/** Whether `next` differs from `stored` by more than the tolerance. */
export function windowDiffers(stored: number | undefined, next: number): boolean {
  return stored === undefined || Math.abs(next - stored) > stored * WINDOW_TOLERANCE;
}

/** A token count for people: `128k`, `1M`, `1.5M`. */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return `${Math.round(tokens / 1000)}k`;
}

/** The restart notice, or undefined when the learned window is close to the one this session uses. */
export function restartNotice(modelId: string, sessionWindow: number, learned: number): string | undefined {
  if (!windowDiffers(sessionWindow, learned)) return undefined;
  const supports = formatTokens(learned / LEARNED_WINDOW_SHARE);
  if (learned > sessionWindow) {
    return `Kiro ${modelId}: context capped at ${formatTokens(sessionWindow)} this session, the model supports about ${supports}. `
      + `Restart OMP to use up to ${formatTokens(learned)}.`;
  }
  return `Kiro ${modelId}: context set to ${formatTokens(sessionWindow)} this session, but the model supports only about ${supports}. `
    + `Restart OMP to use ${formatTokens(learned)}, which OMP compacts within.`;
}
