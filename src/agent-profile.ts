import type * as acp from "@agentclientprotocol/sdk";
import type { Model as OmpModel } from "@oh-my-pi/pi-ai";
import { BRIDGE_TOOL_TITLE_PREFIX } from "./agent-process";
import type { AgentConfig } from "./config";
import { replayBlocks, type PromptBlock } from "./prompt-render";
import type { SessionLog } from "./session-log";
import { kiroProfile } from "./kiro";
import type { HoldToolBridge } from "./tool-bridge";

/** Kiro's context percentage as the host keeps it between updates. */
export type ContextPercentState = { percent?: number; compacted: boolean };

export type ToolCallUpdate = acp.ToolCall | acp.ToolCallUpdate;

/**
 * What differs between agents on the persistent path. The host keeps everything else: the ledger, the request
 * planner, held calls and their queue, the watchdog and the timeouts. See "The agent profile" in
 * `plans/kiro-persistent-sessions-design.md`.
 */
export type AgentProfile = {
  /** Runs before the agent process starts, on every reseed. */
  prepare?(input: { agent: AgentConfig; log: SessionLog }): void;
  /** Fields of `session/new` beyond `cwd`. */
  sessionParams(input: {
    bridge: HoldToolBridge;
    systemPrompt: string;
    /** OMP's context window for the model, in tokens, as OMP's model gives it. */
    contextWindow: OmpModel["contextWindow"];
    holdLimitMs: number;
  }): Omit<acp.NewSessionRequest, "cwd">;
  /** Runs after `session/new`, before the model is set; throws to fail the request (the mode lock). */
  afterSessionCreated(input: {
    agent: AgentConfig;
    connection: acp.ClientConnection["agent"];
    sessionId: string;
    newSession: acp.NewSessionResponse;
    log: SessionLog;
  }): Promise<void>;
  /** The seed prompt of a reseed. */
  seedBlocks(systemPrompt: string, messages: readonly unknown[]): PromptBlock[];
  /** The agent's own name for the tool of a `tool_call` update, for the log; null when it names none. */
  toolName(update: ToolCallUpdate): string | null;
  /** Whether a `tool_call` update is a bridged OMP call; otherwise `builtin-tool-seen` is logged. */
  isBridgeCall(update: ToolCallUpdate): boolean;
  /**
   * The OMP tool name of a bridged ACP tool call, or null when the update is not one (Kiro's "Tool Load", or a call
   * announced only by its server name). Unlike `toolName`, which names any tool for the log, this is for matching an
   * ACP tool call to the held MCP call. Claude's profile always returns null.
   */
  bridgeToolName(update: ToolCallUpdate): string | null;
  /**
   * New input while a call is held. "prompt": answer the held call, then send the input as a second prompt at once
   * (Claude). "reseed": reseed with `input-during-hold`. "handover": answer the held call, wait for the agent's
   * terminal update for it, cancel the agent's step, then send the input in the same session (Kiro, decision H1).
   */
  inputDuringHold: "prompt" | "reseed" | "handover";
  /** Reads the agent's version when ACP `initialize` reports none; undefined when it can't be read. */
  agentVersion?(agent: AgentConfig): Promise<string | undefined>;
  /**
   * Reads Kiro's context percentage and detects a Kiro compaction; the host keeps the returned state. With it, the
   * host reports `contextTokens` scaled from the percentage instead of `usage_update`. Not used by Claude.
   */
  onSessionInfo?(update: unknown, state: ContextPercentState): ContextPercentState;
  /** The credits the ACP session has used so far, from an update that reports them (Kiro). */
  sessionCredits?(update: unknown): number | undefined;
  /** A held call's result with more text than this reseeds with `result-too-large` instead of being answered. */
  maxToolResultChars?: number;
};

function claudeToolName(update: ToolCallUpdate): string | null {
  const meta = (update as { _meta?: { claudeCode?: { toolName?: unknown } } })._meta;
  return typeof meta?.claudeCode?.toolName === "string" && meta.claudeCode.toolName ? meta.claudeCode.toolName : null;
}

/** Claude Code through claude-agent-acp: the system prompt and options in `_meta`, the bridge in its `mcpServers`. */
export const claudeProfile: AgentProfile = {
  sessionParams: ({ bridge, systemPrompt, contextWindow, holdLimitMs }) => ({
    mcpServers: [],
    _meta: {
      systemPrompt,
      claudeCode: { options: {
        tools: [],
        settingSources: [],
        // Only the bridge: no MCP servers from ~/.claude.json or a project, and no claude.ai
        // connectors, which settingSources doesn't cover (found in check 0.4).
        strictMcpConfig: true,
        mcpServers: { "omp-native-tools": bridge.mcpServerForHold() },
        env: {
          MCP_TOOL_TIMEOUT: String(holdLimitMs + 60_000),
          MAX_MCP_OUTPUT_TOKENS: String(contextWindow),
          DISABLE_COMPACT: "1",
          ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          // OMP's context only: no Claude Code memory, CLAUDE.md files or bundled skills (check 0.4).
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
          CLAUDE_CODE_DISABLE_ORG_MEMORY: "1",
          CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
        },
        settings: { autoContinueAtUsageLimit: false, disableClaudeAiConnectors: true, autoMemoryEnabled: false },
      } },
    },
  }),
  afterSessionCreated: async () => {},
  seedBlocks: (_systemPrompt, messages) => replayBlocks(messages as Parameters<typeof replayBlocks>[0]),
  toolName: claudeToolName,
  isBridgeCall: update => (claudeToolName(update) ?? "").startsWith(BRIDGE_TOOL_TITLE_PREFIX),
  bridgeToolName: () => null,
  inputDuringHold: "prompt",
};

/**
 * The profile for an agent on the persistent path: Kiro's for agents with `kiroAgentMode`, otherwise Claude's. With
 * `inputHandover: false`, Kiro's profile restarts on input during a held call instead of handing it over.
 */
export function profileFor(agent: AgentConfig): AgentProfile {
  if (!agent.capabilities?.kiroAgentMode) return claudeProfile;
  return agent.inputHandover === false ? { ...kiroProfile, inputDuringHold: "reseed" } : kiroProfile;
}
