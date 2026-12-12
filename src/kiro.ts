import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { classifyMessage } from "@oh-my-pi/pi-ai/error";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentProfile } from "./agent-profile";
import { BRIDGE_SERVER_NAME, KIRO_BRIDGE_TITLE_PREFIX } from "./agent-process";
import { kiroHomeDirectory, type AgentConfig } from "./config";
import { LEARNED_WINDOW_SHARE } from "./kiro-context";
import type { SessionLog } from "./session-log";
import { replayBlocks } from "./prompt-render";

/**
 * Kiro-specific parts of the one-shot path: the locked-down Kiro agent the plugin maintains, and
 * recognition of Kiro's usage-limit errors.
 */

/** The Kiro agent's name: its file is `~/.kiro/agents/omp-acp-provider.json`, and it is offered as an ACP mode. */
export const KIRO_AGENT_NAME = "omp-acp-provider";

/**
 * The fields the plugin owns. Kiro adds its own (`permissions`, `kiroUpgrade`) when it upgrades the file;
 * those are kept, and only these are compared, so Kiro's additions never cause a rewrite.
 */
export function kiroAgentDefinition(): Record<string, unknown> {
  return {
    name: KIRO_AGENT_NAME,
    description: "Managed by the omp-acp-provider OMP plugin for its ACP sessions: only OMP's tools. "
      + "Not for interactive use. Rewritten when these settings differ; don't edit.",
    mcpServers: {},
    tools: [`@${BRIDGE_SERVER_NAME}`],
    toolAliases: {},
    allowedTools: [`@${BRIDGE_SERVER_NAME}`],
    resources: [],
    toolsSettings: {},
    includeMcpJson: false,
    model: null,
  };
}

/** Where the plugin's Kiro agent file goes: the `agents` folder of the plugin's Kiro home. */
export function kiroAgentsDirectory(agent: Pick<AgentConfig, "env">): string {
  return join(kiroHomeDirectory(agent), "agents");
}

/** Where earlier versions wrote the agent file: the user's own Kiro home. */
function legacyKiroAgentPath(home = process.env.HOME || homedir()): string {
  return join(home, ".kiro", "agents", `${KIRO_AGENT_NAME}.json`);
}

let legacyChecked = false;

/**
 * Removes, once per process, the agent file earlier versions wrote to `~/.kiro/agents`, and Kiro's `.bak` copy of it,
 * so it no longer shows in the user's interactive Kiro. Only a file whose description says the plugin manages it is
 * removed. Returns the paths removed.
 */
export function removeLegacyKiroAgentFile(path = legacyKiroAgentPath()): string[] {
  if (legacyChecked) return [];
  legacyChecked = true;
  const removed: string[] = [];
  for (const candidate of [path, `${path}.bak`]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: unknown; description?: unknown };
      if (parsed.name !== KIRO_AGENT_NAME || typeof parsed.description !== "string"
        || !parsed.description.startsWith("Managed by the omp-acp-provider OMP plugin")) continue;
      rmSync(candidate);
      removed.push(candidate);
    } catch { /* missing or not ours */ }
  }
  return removed;
}

/** Resets the once-per-process check, for tests. */
export function resetLegacyCheck(): void {
  legacyChecked = false;
}

/** Prepares the plugin's Kiro home for a session: the agent file, and the removal of an earlier version's file. */
export function prepareKiroHome(agent: Pick<AgentConfig, "env">, log: SessionLog): void {
  try {
    if (ensureKiroAgentFile(kiroAgentsDirectory(agent)).written) log.write("kiro-agent-file", { written: true });
  } catch (error) {
    // The mode lock fails the request if the agent is missing.
    log.write("kiro-agent-file-failed", { error: error instanceof Error ? error.message : String(error) });
  }
  const removed = removeLegacyKiroAgentFile();
  if (removed.length > 0) log.write("kiro-legacy-agent-removed", { paths: removed });
}

/**
 * Makes sure the Kiro agent file holds the plugin's fields. Writes only when one differs or the file is
 * missing or unreadable, through a temporary file and a rename. Returns whether it wrote.
 */
export function ensureKiroAgentFile(directory: string): { written: boolean } {
  const path = join(directory, `${KIRO_AGENT_NAME}.json`);
  const wanted = kiroAgentDefinition();
  let current: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
  } catch { /* missing or unreadable: written below */ }
  if (current && Object.entries(wanted).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))) {
    return { written: false };
  }
  mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...current, ...wanted }, null, 2)}\n`);
  renameSync(temporary, path);
  return { written: true };
}

type SelectOption = { value: string };
type ConfigOption = { id: string; type?: string; category?: string | null; currentValue?: unknown; options?: unknown };

/** The values a select config option offers, flattening grouped options. */
export function selectValues(option: ConfigOption | undefined): string[] {
  if (!option || !Array.isArray(option.options)) return [];
  return option.options.flatMap((entry: unknown): string[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const group = (entry as { options?: unknown }).options;
    if (Array.isArray(group)) return group.map(item => (item as SelectOption).value).filter(value => typeof value === "string");
    const value = (entry as SelectOption).value;
    return typeof value === "string" ? [value] : [];
  });
}

/** The session's mode option, when Kiro offers the plugin's agent in it. */
export function kiroModeOption(configOptions: readonly ConfigOption[] | null | undefined): ConfigOption | undefined {
  const option = configOptions?.find(entry => entry.type === "select" && (entry.id === "mode" || entry.category === "mode"));
  return selectValues(option).includes(KIRO_AGENT_NAME) ? option : undefined;
}

/** The mode a `session/set_config_option` response reports, or undefined when it carries no mode option. */
export function modeReadback(configOptions: readonly ConfigOption[] | null | undefined): string | undefined {
  const value = configOptions?.find(entry => entry.id === "mode" || entry.category === "mode")?.currentValue;
  return typeof value === "string" ? value : undefined;
}

/** The session could not be locked to the Kiro agent `omp-acp-provider`; the request fails before any prompt. */
export class ModeLockError extends Error {
  constructor(readonly modes: string[], readonly readback: string | undefined) {
    super(`ACP provider: Kiro could not run this session in the agent ${KIRO_AGENT_NAME}, which allows only OMP's tools `
      + `(${modes.includes(KIRO_AGENT_NAME) ? `Kiro reported mode ${JSON.stringify(readback ?? null)}` : modes.length ? "Kiro didn't offer it" : "Kiro offered no modes"}). `
      + `The request was not sent, so Kiro's built-in tools could not run outside OMP. Check ~/.kiro/agents/${KIRO_AGENT_NAME}.json.`);
    this.name = "ModeLockError";
  }
}

/**
 * Locks a Kiro session to the agent `omp-acp-provider`, failing closed. Selects it as the session's mode, then reads the
 * mode back from the response's `configOptions` (check K3: Kiro answers a mode it can't find with no error and leaves
 * the session in `vibe`, so the readback is the only check). Logs `mode-not-locked` and throws `ModeLockError` when
 * Kiro doesn't offer the mode or reports another one.
 */
export async function lockKiroMode(
  newSessionOptions: readonly ConfigOption[] | null | undefined,
  setMode: (configId: string, value: string) => Promise<{ configOptions?: readonly ConfigOption[] | null } | null | undefined>,
  log: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const offered = newSessionOptions?.find(entry => entry.id === "mode" || entry.category === "mode");
  const modes = selectValues(offered);
  const option = kiroModeOption(newSessionOptions);
  if (!option) {
    log("mode-not-locked", { modes });
    throw new ModeLockError(modes, undefined);
  }
  const response = await setMode(option.id, KIRO_AGENT_NAME);
  const readback = modeReadback(response?.configOptions);
  if (readback !== KIRO_AGENT_NAME) {
    log("mode-not-locked", { modes, readback: readback ?? null });
    throw new ModeLockError(modes, readback);
  }
}

export type KiroLimitVerdict =
  | { kind: "usage-limit"; period: "hourly" | "daily" | "weekly" | "monthly" | "overage" | "unknown"; text: string }
  | { kind: "other" };

/**
 * Classifies a Kiro failure. Kiro answers `session/prompt` with JSON-RPC error -32000 whose `data.errorType`
 * names the error class (kiro-cli 3.10.2): `UsageLimitReachedError` ("You've reached your monthly usage
 * limit. ...") and `OverageLimitReachedError` ("You've reached your overage limit."). The credit-rate
 * throttle (`ClientThrottleError`) is short and retryable, so it is left to OMP.
 */
export function classifyKiroFailure(error: unknown): KiroLimitVerdict {
  if (typeof error !== "object" || error === null) return { kind: "other" };
  const data = (error as { data?: unknown }).data;
  const errorType = typeof data === "object" && data !== null ? (data as { errorType?: unknown }).errorType : undefined;
  const message = (error as { message?: unknown }).message;
  const text = typeof message === "string" ? message.replace(/^\s*Internal error:?\s*/i, "") : "";
  if (errorType === "OverageLimitReachedError") return { kind: "usage-limit", period: "overage", text };
  if (errorType !== "UsageLimitReachedError") return { kind: "other" };
  const period = /\b(hourly|daily|weekly|monthly)\b/i.exec(text)?.[1]?.toLowerCase();
  return { kind: "usage-limit", period: (period ?? "unknown") as "hourly" | "daily" | "weekly" | "monthly" | "unknown", text };
}

type ErrorFields = { errorMessage?: string; errorClassificationMessage?: string; errorStatus?: number; errorId?: number };

/**
 * Writes a Kiro usage-limit verdict into the message's error fields so OMP classifies it as a usage limit
 * (and `retry.fallbackOn: usage-limit` switches model). Kiro names no reset time.
 */
export function applyKiroLimit(message: ErrorFields, verdict: KiroLimitVerdict): string | undefined {
  if (verdict.kind !== "usage-limit") return undefined;
  const label = verdict.period === "unknown" ? "" : ` (${verdict.period} limit)`;
  const displayText = `Kiro usage limit reached${label}.${verdict.text ? ` ${verdict.text}` : ""}`;
  delete message.errorId;
  message.errorStatus = 429;
  message.errorClassificationMessage = `Kiro usage limit reached${label}.`;
  message.errorMessage = displayText;
  classifyMessage(message as Parameters<typeof classifyMessage>[0]);
  return displayText;
}

/** The line OMP's system prompt follows at the head of a persistent Kiro session's seed (tested in check K1). */
export const KIRO_SEED_FRAMING = "Instructions from the application you are running inside (OMP, a coding-agent host):";

/** Kiro's context use in a `session_info_update`, a percent (0 to 100), or undefined when the update carries none. */
export function kiroContextPercent(update: unknown): number | undefined {
  const meta = (update as { _meta?: { kiro?: { contextUsage?: { usagePercentage?: unknown }; usagePercentage?: unknown } } })._meta?.kiro;
  const value = meta?.contextUsage?.usagePercentage ?? meta?.usagePercentage;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Kiro cuts any MCP tool result over this many characters to a head-and-tail preview (decision D2). */
export const KIRO_MAX_TOOL_RESULT_CHARS = 30_000;
/** Room below Kiro's limit, for text Kiro or the bridge adds around the result. */
export const KIRO_TOOL_RESULT_MARGIN = 1_000;

/**
 * Whether a percentage drop means Kiro compacted the session: from at least half full to at most half the earlier
 * figure. Check K4 found no compaction signal, so this drop is the only rule; it is set high so normal changes don't
 * trigger it.
 */
export function isKiroCompaction(previous: number | undefined, next: number): boolean {
  return previous !== undefined && previous >= 50 && next <= previous / 2;
}

/**
 * The model's window from a `session_info_update`: the breakdown's token total divided by the percentage, times
 * 0.75 (the estimate's error and Kiro's 80% compaction point), rounded down to 1,000. Undefined when a field is
 * missing, the percentage is zero, or the token counts are incomplete. Kiro doesn't always count a category's
 * tokens: after a replay it sent `yourPrompts` with 1.5% of the context but 0 tokens. So no category may have a
 * share of the context and no tokens, and the categories' own percentages, each rounded to 0.1, must add up to the
 * overall one within 0.3 points plus 10%.
 */
export function learnedKiroWindow(update: unknown): number | undefined {
  const meta = (update as { _meta?: { kiro?: { breakdown?: unknown } } })._meta?.kiro;
  const percent = kiroContextPercent(update);
  if (!meta || typeof meta.breakdown !== "object" || meta.breakdown === null || !percent) return undefined;
  let tokens = 0;
  let parts = 0;
  for (const entry of Object.values(meta.breakdown)) {
    const { tokens: count, percent: share } = (entry ?? {}) as { tokens?: unknown; percent?: unknown };
    if (typeof count === "number" && Number.isFinite(count) && count > 0) tokens += count;
    if (typeof share === "number" && Number.isFinite(share) && share > 0) {
      parts += share;
      if (!(typeof count === "number" && count > 0)) return undefined;
    }
  }
  if (tokens === 0) return undefined;
  if (Math.abs(parts - percent) > 0.3 + percent * 0.1) return undefined;
  // A tiny tolerance keeps floating-point error (9,000 / 0.009) from rounding a whole 1,000 down.
  return Math.floor((tokens * 100 * LEARNED_WINDOW_SHARE) / percent / 1000 + 1e-9) * 1000;
}

/**
 * The credits a Kiro ACP session has used so far, from a `session_info_update` of kind `session_usage`
 * (`_meta.kiro.credits[].usage`, unit `credit`); undefined for any other update. Kiro sends it when a run ends.
 */
export function kiroSessionCredits(update: unknown): number | undefined {
  const meta = (update as { _meta?: { kiro?: { kind?: unknown; credits?: unknown } } })._meta?.kiro;
  if (meta?.kind !== "session_usage" || !Array.isArray(meta.credits)) return undefined;
  let total = 0;
  let found = false;
  for (const entry of meta.credits) {
    const { usage, unit } = (entry ?? {}) as { usage?: unknown; unit?: unknown };
    if (unit === "credit" && typeof usage === "number" && Number.isFinite(usage) && usage >= 0) {
      total += usage;
      found = true;
    }
  }
  return found ? total : undefined;
}

type KiroToolUpdate = { title?: string | null; rawInput?: unknown; _meta?: { kiro?: { serverName?: unknown } } };

/**
 * Kiro (`kiro-cli acp --agent-engine=v3`) on the persistent path: the hold bridge in ACP `mcpServers`, the session
 * locked to the agent `omp-acp-provider`, OMP's system prompt at the head of the seed, and a reseed for input
 * during a held call, because a second `session/prompt` cancels Kiro's run (decision D1).
 */
export const kiroProfile: AgentProfile = {
  prepare: ({ agent, log }) => prepareKiroHome(agent, log),
  sessionParams: ({ bridge }) => ({ mcpServers: [bridge.mcpServerForAcp()] }),
  afterSessionCreated: ({ connection, sessionId, newSession, log }) => lockKiroMode(
    newSession.configOptions,
    (configId, value) => connection.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value }),
    (event, data) => log.write(event, data),
  ),
  seedBlocks: (systemPrompt, messages) => [
    { type: "text", text: `${KIRO_SEED_FRAMING}\n\n${systemPrompt}` },
    ...replayBlocks(messages as Parameters<typeof replayBlocks>[0]),
  ],
  toolName: update => (update as KiroToolUpdate).title || null,
  isBridgeCall: update => {
    const { title, rawInput, _meta } = update as KiroToolUpdate;
    if ((title ?? "").startsWith(KIRO_BRIDGE_TITLE_PREFIX) || _meta?.kiro?.serverName === BRIDGE_SERVER_NAME) return true;
    // Kiro defers MCP tools: before the real call it loads the tool, with rawInput.id "tool::<server>::<tool>" (check K9).
    const id = (rawInput as { id?: unknown } | undefined)?.id;
    return typeof id === "string" && id.startsWith(`tool::${BRIDGE_SERVER_NAME}::`);
  },
  inputDuringHold: "reseed",
  onSessionInfo: (update, state) => {
    const percent = kiroContextPercent(update);
    if (percent === undefined) return state;
    return { percent, compacted: state.compacted || isKiroCompaction(state.percent, percent) };
  },
  learnWindow: update => learnedKiroWindow(update),
  sessionCredits: update => kiroSessionCredits(update),
  maxToolResultChars: KIRO_MAX_TOOL_RESULT_CHARS - KIRO_TOOL_RESULT_MARGIN,
};
