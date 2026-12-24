import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";

export type ModelMetadataOverride = {
  contextWindow?: number;
  maxTokens?: number;
  cost?: Partial<Model["cost"]>;
};

/** What an agent is known to support, set in code on its preset. Not config keys. */
export type PresetCapabilities = {
  /** The agent is Claude Code, whose usage-limit texts `src/limit-classifier.ts` recognizes. */
  limitRecognition?: boolean;
  /** The agent can keep one ACP session open across OMP's requests, with held tool calls. */
  persistentSession?: boolean;
  /** The agent reports a run's token counts in `PromptResponse.usage`. */
  tokenUsage?: boolean;
  /**
   * Approve permission requests only for OMP's bridged tools, and reject the agent's built-in ones,
   * on every path. For agents that would otherwise run shell commands and edits outside OMP.
   */
  bridgeOnlyPermissions?: boolean;
  /**
   * Kiro: maintain the locked-down Kiro agent `omp-acp-provider` (only OMP's tools) and select it as each
   * session's mode.
   */
  kiroAgentMode?: boolean;
  /** Kiro: recognize Kiro's usage-limit errors, so OMP's fallback can switch model. */
  kiroLimitRecognition?: boolean;
  /**
   * Every model the agent can run reads images, so the bare agent model registered at startup, before the agent has
   * reported anything, can say so. OMP keeps that row over the discovered one.
   */
  bareModelImageInput?: boolean;
  /**
   * The agent always has model choices, but can answer `session/new` before it has loaded them and send them afterwards
   * in a `config_option_update`. Discovery waits for them, and fails if they don't come.
   */
  lateModelOption?: boolean;
};

export type AgentConfig = {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  contextWindow: number;
  maxTokens: number;
  metadataProvider?: string;
  modelOverrides: Record<string, ModelMetadataOverride>;
  capabilities?: PresetCapabilities;
  /** Inherited environment variables removed before the agent's own `env` is applied. */
  unsetEnv?: string[];
  /** Set only for agents with `limitRecognition`. */
  weeklyStopThresholdMs?: number;
  /** Keep one ACP session open per OMP session (stage 3). Default false. */
  persistentSession?: boolean;
  /** How long a held tool call may stay open. Set only for agents with `persistentSession`. */
  holdLimitMs?: number;
  /** How long an idle persistent session stays open. Set only for agents with `persistentSession`. */
  idleTimeoutMs?: number;
  /**
   * Kiro only. On input during a held call, hand it over in the same session instead of restarting. Default true.
   * Set only for agents with both `kiroAgentMode` and `persistentSession`.
   */
  inputHandover?: boolean;
};

export type Model = {
  id: string; name: string; api: string; provider: string; baseUrl: string;
  reasoning: boolean; input: ("text" | "image")[]; cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number; maxTokens: number;
};

export const DEFAULT_CONTEXT_WINDOW = 128_000;

export const DEFAULT_MAX_TOKENS = 16_384;

export const API = "omp-acp-agent";

/**
 * The API name of one agent's provider. OMP keeps one stream function per API name, so agents that
 * shared one name were all served by the last agent registered.
 */
export function apiFor(agentId: string): string {
  return `${API}-${agentId}`;
}

export const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

export const AUTO_AGENT_PRESETS: Record<string, Pick<AgentConfig, "id" | "name" | "command" | "args"> & Partial<AgentConfig>> = {
  auggie: { id: "auggie", name: "Auggie", command: "auggie", args: ["--acp"], env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" } },
  bob: { id: "bob", name: "IBM Bob", command: "bob", args: ["acp"] },
  claude: { id: "claude", name: "Claude Agent", command: "claude-agent-acp", args: [], metadataProvider: "anthropic",
    capabilities: { limitRecognition: true, persistentSession: true, tokenUsage: true, bareModelImageInput: true },
    unsetEnv: ["CLAUDE_CODE_EXECUTABLE"] },
  cline: { id: "cline", name: "Cline", command: "cline", args: ["--acp"] },
  codebuddy: { id: "codebuddy", name: "CodeBuddy", command: "codebuddy", args: ["--acp"], metadataProvider: "codebuddy" },
  codex: { id: "codex", name: "Codex", command: "codex-acp", args: [], metadataProvider: "openai" },
  copilot: { id: "copilot", name: "GitHub Copilot", command: "copilot", args: ["--acp"], metadataProvider: "github-copilot" },
  cursor: { id: "cursor", name: "Cursor", command: "cursor-agent", args: ["acp"], metadataProvider: "cursor" },
  gemini: { id: "gemini", name: "Gemini CLI", command: "gemini", args: ["--acp"], metadataProvider: "google" },
  goose: { id: "goose", name: "Goose", command: "goose", args: ["acp"] },
  kimi: { id: "kimi", name: "Kimi Code", command: "kimi", args: ["acp"], metadataProvider: "moonshot" },
  kiro: { id: "kiro", name: "Kiro CLI", command: "kiro-cli", args: ["acp", "--agent-engine=v3"],
    capabilities: { bridgeOnlyPermissions: true, kiroAgentMode: true, kiroLimitRecognition: true, persistentSession: true,
      lateModelOption: true } },
  minimax: { id: "minimax", name: "MiniMax Code", command: "mcode", args: ["acp"], metadataProvider: "minimax" },
  mistral: { id: "mistral", name: "Mistral Vibe", command: "vibe-acp", args: [], metadataProvider: "mistral" },
  opencode: { id: "opencode", name: "OpenCode", command: "opencode", args: ["acp"], metadataProvider: "opencode" },
  qwen: { id: "qwen", name: "Qwen Code", command: "qwen", args: ["--acp", "--experimental-skills"], metadataProvider: "alibaba" },
};

/** A weekly limit whose reset is further away than this stops the run instead of falling back. */
export const DEFAULT_WEEKLY_STOP_THRESHOLD_MS = 12 * 60 * 60 * 1000;
/** Default hold limit: 55 minutes, below the 1-hour prompt cache. Check 0.7 may lower it. */
export const DEFAULT_HOLD_LIMIT_MS = 55 * 60 * 1000;
/** A shorter hold would end most tool calls in a reseed. */
export const MIN_HOLD_LIMIT_MS = 60 * 1000;
/** Default idle timeout: the assumed 1-hour prompt cache lifetime, until check 0.13 measures it. */
export const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60 * 1000;

/** Passed at `session/new` to Claude Code, so a usage limit fails the prompt instead of waiting. */
export const CLAUDE_CODE_SESSION_META = { claudeCode: { options: { settings: { autoContinueAtUsageLimit: false } } } };

export const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function positiveInteger(value: unknown, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return result;
}

export function readModelOverrides(value: unknown, label: string): Record<string, ModelMetadataOverride> {
  if (!isRecord(value)) throw new Error(`${label} must map model IDs to metadata`);
  const result: Record<string, ModelMetadataOverride> = {};
  for (const [modelId, rawOverride] of Object.entries(value)) {
    if (!modelId || !isRecord(rawOverride)) throw new Error(`${label}.${modelId} must be an object`);
    const override: ModelMetadataOverride = {};
    if (rawOverride.contextWindow !== undefined) override.contextWindow = positiveInteger(rawOverride.contextWindow, 0, `${label}.${modelId}.contextWindow`);
    if (rawOverride.maxTokens !== undefined) override.maxTokens = positiveInteger(rawOverride.maxTokens, 0, `${label}.${modelId}.maxTokens`);
    if (rawOverride.cost !== undefined) {
      if (!isRecord(rawOverride.cost)) throw new Error(`${label}.${modelId}.cost must be an object`);
      const cost: Partial<Model["cost"]> = {};
      for (const [key, rawCost] of Object.entries(rawOverride.cost)) {
        if (!(COST_KEYS as readonly string[]).includes(key) || typeof rawCost !== "number" || !Number.isFinite(rawCost) || rawCost < 0) {
          throw new Error(`${label}.${modelId}.cost.${key} must be a non-negative number`);
        }
        cost[key as keyof Model["cost"]] = rawCost;
      }
      override.cost = cost;
    }
    result[modelId] = override;
  }
  return result;
}

/** OMP's agent directory: `PI_CODING_AGENT_DIR`, or `~/.omp/agent`. */
export function agentDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.PI_CODING_AGENT_DIR || `${homedir()}/.omp/agent`);
}

/**
 * The Kiro home (`KIRO_HOME`) for the plugin's `kiro-cli` processes: the agent's own `env.KIRO_HOME` if set, otherwise
 * a directory of the plugin's under OMP's agent directory. It replaces `~/.kiro`, so the user's skills, steering,
 * custom agents and plugins stay out of OMP sessions, and OMP's sessions stay out of the user's. Kiro's login is
 * stored elsewhere and is unaffected.
 */
export function kiroHomeDirectory(agent: Pick<AgentConfig, "env">, env: NodeJS.ProcessEnv = process.env): string {
  const configured = agent.env.KIRO_HOME?.trim();
  return configured ? resolve(configured) : join(agentDirectory(env), "acp-provider", "kiro-home");
}

/** An absolute path with the symlinks of its longest existing prefix resolved, as Kiro does (`realpathTolerant`). */
function realpathTolerant(path: string): string {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
}

export type KiroHomeRejection = "relative" | "root" | "contains-home";

/**
 * Why `kiro-cli` would ignore `value` as `KIRO_HOME` and silently use `~/.kiro`, or undefined if it would use it. The
 * rules of Kiro 3.10.2 (`rejectionReason` in its ACP server): the value must be absolute, and, with symlinks resolved
 * on both sides, neither a filesystem root nor `home` or a directory containing it. `value` is already trimmed.
 */
export function kiroHomeRejection(value: string, home: string): KiroHomeRejection | undefined {
  if (!isAbsolute(value)) return "relative";
  const resolved = realpathTolerant(resolve(value));
  if (parse(resolved).root === resolved) return "root";
  const homeFromValue = relative(resolved, realpathTolerant(resolve(home)));
  if (homeFromValue === "" || (!homeFromValue.startsWith("..") && !isAbsolute(homeFromValue))) return "contains-home";
  return undefined;
}

const KIRO_HOME_REJECTIONS: Record<KiroHomeRejection, string> = {
  relative: "is not an absolute path",
  root: "is a filesystem root",
  "contains-home": "is the home directory or contains it",
};

export function nonNegativeInteger(value: unknown, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return result;
}

/** The agent `auto.<id>` gives for a preset. */
function presetAgent(preset: (typeof AUTO_AGENT_PRESETS)[string]): AgentConfig {
  return {
    id: preset.id, name: preset.name, command: preset.command, args: [...preset.args], env: {},
    metadataProvider: preset.metadataProvider,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    modelOverrides: {},
    ...(preset.capabilities ? { capabilities: { ...preset.capabilities } } : {}),
    ...(preset.unsetEnv ? { unsetEnv: [...preset.unsetEnv] } : {}),
    ...(preset.capabilities?.limitRecognition ? { weeklyStopThresholdMs: DEFAULT_WEEKLY_STOP_THRESHOLD_MS } : {}),
    ...(preset.capabilities?.persistentSession
      ? { persistentSession: true, holdLimitMs: DEFAULT_HOLD_LIMIT_MS, idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS }
      : {}),
    ...(handsOverInput(preset.capabilities) ? { inputHandover: true } : {}),
  };
}

/** Whether a preset takes `inputHandover`: Kiro's persistent sessions. */
function handsOverInput(capabilities: PresetCapabilities | undefined): boolean {
  return capabilities?.kiroAgentMode === true && capabilities.persistentSession === true;
}

export function presetFor(id: string): (typeof AUTO_AGENT_PRESETS)[string] | undefined {
  return Object.hasOwn(AUTO_AGENT_PRESETS, id) ? AUTO_AGENT_PRESETS[id] : undefined;
}

export function readAgents(path = resolve(agentDirectory(), "acp-provider.json")): AgentConfig[] {
  if (!existsSync(path)) return [];
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(data)) throw new Error(`${path}: expected an object`);
  const auto = data.auto ?? {};
  if (!isRecord(auto)) throw new Error(`${path}: auto must map built-in ACP names to booleans`);
  const configuredAgents = data.agents ?? [];
  if (!Array.isArray(configuredAgents)) throw new Error(`${path}: agents must be an array`);
  const agents = new Map<string, AgentConfig>();
  for (const [id, enabled] of Object.entries(auto)) {
    const preset = presetFor(id);
    if (!preset || typeof enabled !== "boolean") throw new Error(`${path}: auto.${id} must be a supported ACP name with a boolean value`);
    if (enabled) agents.set(id, presetAgent(preset));
  }
  const configuredIds = new Set<string>();
  for (const [index, entry] of configuredAgents.entries()) {
    const label = `${path}: agents[${index}]`;
    if (!isRecord(entry)) throw new Error(`${label} must be an object`);
    const id = entry.id;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id) || configuredIds.has(id)) {
      throw new Error(`${label}.id must be unique and contain only letters, digits, _ or -`);
    }
    configuredIds.add(id);
    // An entry with a preset's id starts from what `auto.<id>` gives, whether or not `auto.<id>` is on.
    const preset = presetFor(id);
    const previous = agents.get(id) ?? (preset ? presetAgent(preset) : undefined);
    const command = entry.command ?? previous?.command;
    if (typeof command !== "string" || !command.trim()) throw new Error(`${label}.command is required`);
    const rawArgs = entry.args ?? previous?.args ?? [];
    if (!Array.isArray(rawArgs) || !rawArgs.every(value => typeof value === "string")) throw new Error(`${label}.args must be strings`);
    const rawEnv = entry.env ?? previous?.env ?? {};
    if (!isRecord(rawEnv) || Object.entries(rawEnv).some(([key, value]) => !key || key.includes("=") || typeof value !== "string")) {
      throw new Error(`${label}.env must map names to strings`);
    }
    const env = Object.fromEntries(Object.entries(rawEnv).map(([key, value]) => [key, value as string]));
    const kiroHome = preset?.capabilities?.kiroAgentMode ? env.KIRO_HOME?.trim() : undefined;
    if (kiroHome) {
      // The home Kiro's process sees: the entry's own HOME, if it sets one.
      const rejection = kiroHomeRejection(kiroHome, env.HOME || homedir());
      if (rejection) {
        throw new Error(`${label}.env.KIRO_HOME ${KIRO_HOME_REJECTIONS[rejection]}; Kiro would ignore it and use ~/.kiro instead`);
      }
    }
    const metadataProvider = entry.metadataProvider ?? previous?.metadataProvider;
    if (metadataProvider !== undefined && (typeof metadataProvider !== "string" || !metadataProvider.trim())) {
      throw new Error(`${label}.metadataProvider must be a non-empty string`);
    }
    const modelOverrides = readModelOverrides(entry.modelOverrides ?? {}, `${label}.modelOverrides`);
    const presetCapabilities = preset?.capabilities;
    if (entry.weeklyStopThresholdMs !== undefined && !presetCapabilities?.limitRecognition) {
      throw new Error(`${label}.weeklyStopThresholdMs is only supported for agents with usage-limit recognition (claude)`);
    }
    for (const key of ["persistentSession", "holdLimitMs", "idleTimeoutMs"] as const) {
      if (entry[key] !== undefined && !presetCapabilities?.persistentSession) {
        throw new Error(`${label}.${key} is only supported for agents with persistent sessions (claude, kiro)`);
      }
    }
    if (entry.persistentSession !== undefined && typeof entry.persistentSession !== "boolean") {
      throw new Error(`${label}.persistentSession must be a boolean`);
    }
    if (entry.inputHandover !== undefined && !handsOverInput(presetCapabilities)) {
      throw new Error(`${label}.inputHandover is only supported for agents with Kiro persistent sessions (kiro)`);
    }
    if (entry.inputHandover !== undefined && typeof entry.inputHandover !== "boolean") {
      throw new Error(`${label}.inputHandover must be a boolean`);
    }
    const inputHandover = handsOverInput(presetCapabilities)
      ? (entry.inputHandover as boolean | undefined) ?? previous?.inputHandover ?? true
      : undefined;
    const holdLimitMs = presetCapabilities?.persistentSession
      ? positiveInteger(entry.holdLimitMs, previous?.holdLimitMs ?? DEFAULT_HOLD_LIMIT_MS, `${label}.holdLimitMs`)
      : undefined;
    if (holdLimitMs !== undefined && holdLimitMs < MIN_HOLD_LIMIT_MS) {
      throw new Error(`${label}.holdLimitMs must be at least ${MIN_HOLD_LIMIT_MS}`);
    }
    const idleTimeoutMs = presetCapabilities?.persistentSession
      ? positiveInteger(entry.idleTimeoutMs, previous?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS, `${label}.idleTimeoutMs`)
      : undefined;
    const persistentSession = presetCapabilities?.persistentSession
      ? (entry.persistentSession as boolean | undefined) ?? previous?.persistentSession ?? false
      : undefined;
    const weeklyStopThresholdMs = presetCapabilities?.limitRecognition
      ? nonNegativeInteger(entry.weeklyStopThresholdMs, previous?.weeklyStopThresholdMs ?? DEFAULT_WEEKLY_STOP_THRESHOLD_MS, `${label}.weeklyStopThresholdMs`)
      : undefined;
    agents.set(id, {
      id,
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name : previous?.name ?? id,
      command,
      args: rawArgs,
      env,
      contextWindow: positiveInteger(entry.contextWindow, previous?.contextWindow ?? DEFAULT_CONTEXT_WINDOW, `${label}.contextWindow`),
      maxTokens: positiveInteger(entry.maxTokens, previous?.maxTokens ?? DEFAULT_MAX_TOKENS, `${label}.maxTokens`),
      modelOverrides: { ...previous?.modelOverrides, ...modelOverrides },
      ...(presetCapabilities ? { capabilities: { ...presetCapabilities } } : {}),
      ...(preset?.unsetEnv ? { unsetEnv: [...preset.unsetEnv] } : {}),
      ...(weeklyStopThresholdMs === undefined ? {} : { weeklyStopThresholdMs }),
      ...(persistentSession === undefined ? {} : { persistentSession, holdLimitMs, idleTimeoutMs }),
      ...(inputHandover === undefined ? {} : { inputHandover }),
      ...(typeof metadataProvider === "string" ? { metadataProvider } : {}),
    });
  }
  return [...agents.values()];
}
