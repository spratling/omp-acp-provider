import { calculateCost } from "@oh-my-pi/pi-catalog";
import type { Model, Usage } from "@oh-my-pi/pi-ai";

const PROMPT_USAGE_FIELDS = [
  ["inputTokens", "input"],
  ["outputTokens", "output"],
  ["cachedReadTokens", "cacheRead"],
  ["cachedWriteTokens", "cacheWrite"],
] as const;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Reads the token counts an ACP run reports in `PromptResponse.usage` and prices them at the model's
 * rates. The stable ACP `PromptResponse` type has no `usage` field, so the caller passes it as
 * `unknown`. A missing or malformed field counts as zero; with no valid field, returns undefined.
 */
export function mapPromptUsage(raw: unknown, model: Pick<Model, "cost">): Usage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const fields = raw as Record<string, unknown>;
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  let found = false;
  for (const [field, key] of PROMPT_USAGE_FIELDS) {
    const count = tokenCount(fields[field]);
    if (count === undefined) continue;
    usage[key] = count;
    found = true;
  }
  if (!found) return undefined;
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  calculateCost(model as Model, usage);
  return usage;
}

/** The last context size seen in one ACP session. */
export type ContextUsageState = { last?: number };

/**
 * Sets `usage.contextTokens` from a `usage_update`'s `used`, or, with no update, from the last value
 * seen in the same ACP session. A `used` of 0 after a nonzero value is ignored.
 */
export function applyContextUsage(usage: Usage, update: { used?: unknown } | undefined, state: ContextUsageState): void {
  const used = tokenCount(update?.used);
  if (used !== undefined && !(used === 0 && (state.last ?? 0) > 0)) state.last = used;
  if (state.last !== undefined) usage.contextTokens = state.last;
}

/** Kiro compacts a session on its own at this percentage of the model's window. */
export const KIRO_COMPACTION_PERCENT = 80;

/**
 * The `contextTokens` reported for Kiro: its context percentage scaled so that Kiro's 80% maps to the full window
 * the plugin reports, `min(window, window x percent / 80)`. OMP compacts below its full window, so before Kiro does.
 */
export function scaledContextTokens(window: number, percent: number): number {
  return Math.min(window, Math.round(window * percent / KIRO_COMPACTION_PERCENT));
}
