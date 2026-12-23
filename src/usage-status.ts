import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { agentEnvironment, withAcp } from "./agent-process";
import { isRecord, type AgentConfig } from "./config";

/**
 * Plan usage in OMP's status bar, for the agents the session has used: `Claude 42%/31% Kiro 10%`.
 *
 * The figures come only from what each official CLI returns itself, under its own login. The plugin never reads a
 * CLI's stored token or calls a provider's service. Neither query sends a prompt, so no model runs.
 */

export const USAGE_STATUS_KEY = "omp-acp-provider-usage";
/** An agent's usage is read at most this often. */
export const USAGE_REFRESH_MS = 60_000;
const USAGE_TIMEOUT_MS = 20_000;
const EXPIRY_NOTE_DAYS = 7;
/** Expiring credits are noted only when at least this share of all credits. */
const EXPIRY_NOTE_SHARE = 0.1;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** `Claude <5-hour>%/<weekly>%` from Claude Code's `get_usage` response; undefined without plan limits (an API key). */
export function formatClaudeUsage(response: unknown): string | undefined {
  const limits = isRecord(response) && isRecord(response.rate_limits) ? response.rate_limits : undefined;
  if (!limits) return undefined;
  const percent = (window: unknown) => {
    const used = isRecord(window) ? count(window.utilization) : undefined;
    return used === undefined ? "-" : `${Math.round(used)}%`;
  };
  const fiveHour = percent(limits.five_hour);
  const weekly = percent(limits.seven_day);
  return fiveHour === "-" && weekly === "-" ? undefined : `Claude ${fiveHour}/${weekly}`;
}

/**
 * `Kiro <percent>%` of all credits together: the plan's, every bonus group's and every add-on's. In the last week
 * before a large group expires, adds what will be lost: `Kiro 10% (19k exp 6d)`.
 */
export function formatKiroUsage(response: unknown): string | undefined {
  const data = isRecord(response) && isRecord(response.data) ? response.data : undefined;
  if (!data) return undefined;
  let used = 0;
  let total = 0;
  let expiring = 0;
  let expiryDays = Infinity;
  const list = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);
  for (const plan of list(data.usageBreakdowns)) {
    const limit = count(plan.limit);
    if (plan.resourceType !== "CREDIT" || limit === undefined) continue;
    used += Math.min(count(plan.used) ?? 0, limit);
    total += limit;
  }
  for (const grant of [...list(data.bonusCredits), ...list(data.addOnCredits)]) {
    const limit = count(grant.total) ?? count(grant.limit);
    if (limit === undefined) continue;
    const spent = Math.min(count(grant.used) ?? 0, limit);
    used += spent;
    total += limit;
    const days = count(grant.daysUntilExpiry);
    if (days === undefined || days > EXPIRY_NOTE_DAYS) continue;
    expiring += limit - spent;
    expiryDays = Math.min(expiryDays, days);
  }
  if (total <= 0) return undefined;
  const text = `Kiro ${Math.round(100 * used / total)}%`;
  if (expiring < total * EXPIRY_NOTE_SHARE) return text;
  const amount = expiring >= 1000 ? `${Math.round(expiring / 1000)}k` : String(Math.round(expiring));
  return `${text} (${amount} exp ${Math.floor(expiryDays)}d)`;
}

/** Asks Claude Code for its plan usage over its stream-json control channel. */
export async function readClaudeUsage(agent: AgentConfig, timeoutMs = USAGE_TIMEOUT_MS): Promise<string | undefined> {
  const env = agentEnvironment(agent);
  const child = spawn(env.CLAUDE_CODE_EXECUTABLE || "claude", ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--tools", ""],
  { cwd: homedir(), env, stdio: ["pipe", "pipe", "ignore"] });
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const timer = setTimeout(() => reject(new Error("Claude Code didn't answer the usage request")), timeoutMs);
  timer.unref?.();
  child.once("error", reject);
  child.once("close", () => reject(new Error("Claude Code exited before answering the usage request")));
  child.stdin.on("error", () => { /* it exited; `close` reports it */ });
  const send = (id: string, subtype: string) =>
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: id, request: { subtype } })}\n`);
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      const response = isRecord(message) && message.type === "control_response" && isRecord(message.response) ? message.response : undefined;
      if (!response) continue;
      if (response.subtype === "error") reject(new Error(`Claude Code refused the usage request: ${String(response.error)}`));
      else if (response.request_id === "init") send("usage", "get_usage");
      else if (response.request_id === "usage") resolve(response.response);
    }
  });
  try {
    send("init", "initialize");
    return formatClaudeUsage(await promise);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
  }
}

/** Asks Kiro's engine for the account's credits over ACP. Opens no session. */
export async function readKiroUsage(agent: AgentConfig, timeoutMs = USAGE_TIMEOUT_MS): Promise<string | undefined> {
  let text: string | undefined;
  await withAcp(agent, homedir(), AbortSignal.timeout(timeoutMs), async connection => {
    text = formatKiroUsage(await connection.request("_kiro/account/getUsage", {}));
  }, async () => ({ outcome: { outcome: "cancelled" } }));
  return text;
}

export type UsageReader = (agent: AgentConfig) => Promise<string | undefined>;

/** The usage reader for an agent, or undefined for one whose CLI offers no usage query the plugin knows. */
export function usageReaderFor(agent: AgentConfig): UsageReader | undefined {
  if (agent.capabilities?.kiroAgentMode) return readKiroUsage;
  if (agent.id === "claude") return readClaudeUsage;
  return undefined;
}

type StatusUi = { setStatus(key: string, text: string | undefined): void };
type Entry = { text?: string; readAt: number; reading: boolean; timer?: ReturnType<typeof setTimeout> };

/** Keeps the status text: one part per agent used in the session, in order of first use. */
export class UsageStatus {
  #ui?: StatusUi;
  #used = new Set<string>();
  #entries = new Map<string, Entry>();
  #shown?: string;

  constructor(readonly readerFor: (agent: AgentConfig) => UsageReader | undefined = usageReaderFor,
    readonly refreshMs = USAGE_REFRESH_MS) {}

  /** Starts an OMP session's display, empty until an agent is used. */
  start(ui: unknown): void {
    this.#ui = typeof (ui as Partial<StatusUi> | undefined)?.setStatus === "function" ? ui as StatusUi : undefined;
    this.#used.clear();
    for (const entry of this.#entries.values()) { clearTimeout(entry.timer); entry.timer = undefined; }
    this.#shown = undefined;
    this.#ui?.setStatus(USAGE_STATUS_KEY, undefined);
  }

  /** Call when a request to `agent` starts and when it ends. Never throws and never delays the request. */
  touch(agent: AgentConfig, onError?: (error: unknown) => void): void {
    const reader = this.readerFor(agent);
    if (!this.#ui || !reader) return;
    this.#used.add(agent.id);
    const entry = this.#entries.get(agent.id) ?? { readAt: -Infinity, reading: false };
    this.#entries.set(agent.id, entry);
    this.#render();
    if (entry.timer) return;
    const wait = entry.readAt + this.refreshMs - Date.now();
    if (wait <= 0 && !entry.reading) {
      void this.#read(agent, reader, entry, onError);
      return;
    }
    // Read again once allowed, so the last request of a burst is counted.
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (this.#used.has(agent.id) && !entry.reading) void this.#read(agent, reader, entry, onError);
    }, Math.max(wait, 1000));
    entry.timer.unref?.();
  }

  async #read(agent: AgentConfig, reader: UsageReader, entry: Entry, onError?: (error: unknown) => void): Promise<void> {
    entry.reading = true;
    entry.readAt = Date.now();
    try {
      entry.text = await reader(agent);
    } catch (error) {
      onError?.(error); // The last figures stay.
    } finally {
      entry.reading = false;
    }
    this.#render();
  }

  #render(): void {
    const text = [...this.#used].flatMap(id => this.#entries.get(id)?.text ?? []).join(" ") || undefined;
    if (text === this.#shown) return;
    this.#shown = text;
    try { this.#ui?.setStatus(USAGE_STATUS_KEY, text); } catch { /* the session is gone */ }
  }
}
