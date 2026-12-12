import * as acp from "@agentclientprotocol/sdk";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getStreamIdleTimeoutMs } from "@oh-my-pi/pi-ai/utils/idle-iterator";
import type { ExtensionAPI, ExtensionContext, ExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AssistantMessage, Tool as OmpTool } from "@oh-my-pi/pi-ai";
import {
  AgentRunError, agentEnvironment, allowBridgePermission, allowPermissionRequest, prepareAgentLaunch, shouldUseOmpSystemPrompt, withAcp,
} from "./src/agent-process";
import {
  CLAUDE_CODE_SESSION_META, apiFor, DEFAULT_HOLD_LIMIT_MS, DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_WEEKLY_STOP_THRESHOLD_MS, agentDirectory, readAgents,
  type AgentConfig,
} from "./src/config";
import { createAssistantWriter } from "./src/assistant-writer";
import { applyKiroLimit, classifyKiroFailure, ensureKiroAgentFile, kiroSessionCredits, learnedKiroWindow, lockKiroMode } from "./src/kiro";
import {
  restartNotice, seedKiroWindows, startupKiroWindows, storeLearnedKiroWindow, learnedKiroWindows, windowDiffers,
} from "./src/kiro-context";
import { agentErrorTexts, applyLimitVerdict, classifyAgentFailure, classifyFinalText, LimitReplyError } from "./src/limit-classifier";
import {
  agentModel, codeBuddyLocalStorageDirectory, currentModelProvider, discover, findCatalogModel, getRuntimeModelMetadata,
  readAgentRuntimeModelMetadata, readCodeBuddyRuntimeModels, readOpenCodeRuntimeModels,
} from "./src/model-catalog";
import { composeOmpSystemPrompt, flattenPrompt, promptInstructions, toolNotice } from "./src/prompt-render";
import { systemKeyOf, toolsKeyOf } from "./src/ledger";
import { SessionHost, hostFor, liveHostCount, stallError } from "./src/session-host";
import { openSessionLog, type SessionLog } from "./src/session-log";
import { createOmpToolBridge, type OmpToolBridge, type OmpToolRequest } from "./src/tool-bridge";
import { applyContextUsage, mapPromptUsage, type ContextUsageState } from "./src/usage-mapper";


/**
 * Classifies a failed run of an agent with `limitRecognition`, writes the verdict into the message,
 * logs it to the OMP session's log, and shows a weekly limit as an error notice.
 */
function recordLimitVerdict(agent: AgentConfig, message: AssistantMessage, error: unknown, sessionId: string | undefined,
  noticeContext: Pick<ExtensionContext, "ui" | "hasUI"> | undefined, log?: SessionLog): void {
  const original = error instanceof AgentRunError ? error.cause : error;
  const verdict = error instanceof LimitReplyError ? error.verdict : classifyAgentFailure(original);
  const sessionLog = log ?? openSessionLog(agentDirectory(), sessionId ?? "unknown-session", agent.id);
  const stderrTail = error instanceof AgentRunError ? error.stderrTail : undefined;
  if (verdict.kind !== "usage-limit") {
    sessionLog.write("limit-verdict", {
      verdict: "other",
      errorTexts: agentErrorTexts(original),
      ...(stderrTail ? { stderrTail } : {}),
    });
    return;
  }
  const applied = applyLimitVerdict(message, verdict, {
    weeklyStopThresholdMs: agent.weeklyStopThresholdMs ?? DEFAULT_WEEKLY_STOP_THRESHOLD_MS,
  });
  sessionLog.write("limit-verdict", {
    verdict: "usage-limit",
    limitKind: verdict.limitKind,
    ...(verdict.resetAt === undefined ? { resetMissing: true } : { resetAt: new Date(verdict.resetAt).toISOString() }),
    stopped: applied?.stopped ?? false,
    source: error instanceof LimitReplyError ? "reply" : "error",
    errorTexts: error instanceof LimitReplyError ? [error.message] : agentErrorTexts(original),
    ...(stderrTail ? { stderrTail } : {}),
  });
  if (verdict.limitKind === "weekly" && applied && noticeContext?.hasUI) noticeContext.ui.notify(applied.displayText, "error");
}

/**
 * Records a failed run's limit verdict, on both paths, by the agent's capabilities: Claude's texts with
 * `limitRecognition`, Kiro's errors with `kiroLimitRecognition`.
 */
function recordFailure(agent: AgentConfig, message: AssistantMessage, error: unknown, sessionId: string | undefined,
  noticeContext: Pick<ExtensionContext, "ui" | "hasUI"> | undefined): void {
  if (agent.capabilities?.limitRecognition) recordLimitVerdict(agent, message, error, sessionId, noticeContext);
  if (agent.capabilities?.kiroLimitRecognition) {
    const original = error instanceof AgentRunError ? error.cause : error;
    const verdict = classifyKiroFailure(original);
    if (verdict.kind === "usage-limit") {
      applyKiroLimit(message, verdict);
      openSessionLog(agentDirectory(), sessionId ?? "unknown-session", agent.id).write("limit-verdict", {
        verdict: "usage-limit", agent: "kiro", period: verdict.period, errorTexts: agentErrorTexts(original),
      });
    }
  }
}

/** The notice for a Kiro reseed caused by a message sent while a tool was running (CUJ 2 in the design). */
function inputDuringHoldNotice(contextPercent: number | undefined): string {
  const context = contextPercent === undefined ? "" : ` (context ${Math.round(contextPercent)}% full)`;
  return `Kiro: a message sent while a tool was running restarted the session and replayed the whole conversation${context}. `
    + "To avoid the replay, send it as a follow-up (Ctrl+Q), which waits until Kiro finishes.";
}

/** Models whose restart notice this OMP process has shown, per OMP session: `<session id>\n<model id>`. */
const windowNoticesShown = new Set<string>();

/**
 * Handles a Kiro model's window learned after a turn, on either path (decision W1). Updates the learned list when
 * the model is missing from it (and from the seed) or its value differs by more than 10%, and shows the restart
 * notice once per model per OMP session when the learned window differs from the one this session uses, unless an
 * override sets the model's window. `auto` (the bare agent id) picks models per task and isn't learned.
 */
function recordLearnedWindow(agent: AgentConfig, modelId: string, learned: number, sessionWindow: number, sessionId: string,
  log: SessionLog, noticeContext: Pick<ExtensionContext, "ui" | "hasUI"> | undefined): void {
  if (modelId === agent.id) return;
  const stored = { ...seedKiroWindows(), ...learnedKiroWindows(agentDirectory()) }[modelId];
  if (windowDiffers(stored, learned)) {
    try {
      storeLearnedKiroWindow(agentDirectory(), modelId, learned);
      log.write("kiro-window-learned", { model: modelId, window: learned, previous: stored ?? null });
    } catch (error) {
      log.write("kiro-window-store-failed", { model: modelId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (agent.modelOverrides[modelId]?.contextWindow !== undefined) return;
  const text = restartNotice(modelId, sessionWindow, learned);
  const key = `${sessionId}\n${modelId}`;
  if (!text || windowNoticesShown.has(key)) return;
  windowNoticesShown.add(key);
  log.write("notice", { text });
  if (noticeContext?.hasUI) noticeContext.ui.notify(text, learned > sessionWindow ? "info" : "warning");
}

/** Request option fields that might tell a subagent's or a side request apart from the main session's. */
const MARKER_OPTIONS = ["initiatorOverride", "promptCacheKey", "metadata", "requestMetadata", "taskBudget"] as const;

/**
 * Logs what identifies a request and what would make a persistent session reseed: hashes and counts
 * only, never prompt text. Used by design checks 0.5 and 0.6.
 */
function logRequest(log: SessionLog, context: { systemPrompt?: unknown; messages: readonly unknown[]; tools?: readonly OmpTool[] },
  options: Record<string, unknown>): void {
  const markers: Record<string, unknown> = {};
  for (const key of MARKER_OPTIONS) {
    const value = options[key];
    if (value === undefined) continue;
    markers[key] = typeof value === "object" && value !== null ? Object.keys(value) : value;
  }
  log.write("request", {
    parentSessionId: options.parentSessionId ?? null,
    providerSessionState: options.providerSessionState instanceof Map,
    messages: context.messages.length,
    lastRole: (context.messages.at(-1) as { role?: unknown } | undefined)?.role ?? null,
    tools: context.tools?.length ?? 0,
    systemKey: systemKeyOf(composeOmpSystemPrompt(context as Parameters<typeof composeOmpSystemPrompt>[0], true)).slice(0, 16),
    toolsKey: toolsKeyOf(context.tools ?? []).slice(0, 16),
    optionKeys: Object.keys(options).filter(key => options[key] !== undefined).sort(),
    ...markers,
  });
}

export default function ompAcpProvider(pi: ExtensionAPI) {
  let modelQuery: ExtensionModelQuery | undefined;
  // streamSimple gets no extension context, so the latest one is kept for notices.
  let noticeContext: Pick<ExtensionContext, "ui" | "hasUI"> | undefined;
  pi.on("session_start", (_event, context) => {
    modelQuery = context.models;
    noticeContext = context;
  });
  const agents = readAgents();
  for (const agent of agents) {
    // Kiro: the seeded and learned windows, reported when OMP reads the model list (decision W1).
    const observedContextWindows = agent.capabilities?.kiroAgentMode ? startupKiroWindows(agentDirectory()) : new Map<string, number>();
    const runtimeModels = readAgentRuntimeModelMetadata(agent);
    const initial = [agentModel(agent, agent.id, agent.name, false, undefined, undefined, getRuntimeModelMetadata(agent, agent.id, runtimeModels))];
    pi.registerProvider(`acp-${agent.id}`, {
      api: apiFor(agent.id),
      baseUrl: `acp://${agent.id}`,
      apiKey: "acp-agent-managed",
      models: initial,
      async fetchDynamicModels(_apiKey) {
        return discover(agent, process.cwd(), modelQuery, observedContextWindows);
      },
      streamSimple(model, context, options = {}) {
        const stream = createAssistantMessageEventStream();
        const writer = createAssistantWriter(model, stream);
        const { message } = writer;
        const append = writer.append;
        const selectedModel = model.id.startsWith(`${agent.id}/`) ? model.id.slice(agent.id.length + 1) : undefined;
        const observedModelId = selectedModel ?? agent.id;
        const sessionId = options.sessionId ?? "unknown-session";
        const sessionLog = () => openSessionLog(agentDirectory(), sessionId, agent.id);
        if (agent.capabilities?.persistentSession) logRequest(sessionLog(), context, options as unknown as Record<string, unknown>);
        if (agent.persistentSession) {
          if (!options.parentSessionId && (context.tools?.length ?? 0) > 0) {
            const found = hostFor(sessionId, agent.id, { providerSessionState: options.providerSessionState }, onClosed => {
              const log = sessionLog();
              const host = new SessionHost({
                agent, sessionId, cwd: options.cwd || process.cwd(), log,
                holdLimitMs: agent.holdLimitMs ?? DEFAULT_HOLD_LIMIT_MS,
                idleTimeoutMs: agent.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
                ...(getStreamIdleTimeoutMs() === undefined ? {} : { streamIdleTimeoutMs: getStreamIdleTimeoutMs() }),
                onContextWindow: (modelId, size) => observedContextWindows.set(modelId, size),
                onLearnedWindow: (modelId, learned, sessionWindow) =>
                  recordLearnedWindow(agent, modelId, learned, sessionWindow, sessionId, log, noticeContext),
                onReseed: (reason, contextPercent) => {
                  if (reason !== "input-during-hold" || !agent.capabilities?.kiroAgentMode) return;
                  const text = inputDuringHoldNotice(contextPercent);
                  log.write("notice", { text });
                  if (noticeContext?.hasUI) noticeContext.ui.notify(text, "info");
                },
                onClosed: closed => {
                  onClosed(closed);
                  log.write("live-hosts", { count: liveHostCount(agent.id), change: "closed" });
                },
              });
              log.write("live-hosts", { count: liveHostCount(agent.id) + 1, change: "opened" });
              return host;
            });
            if (found.host) {
              const host = found.host;
              void (async () => {
                try {
                  const result = await host.step(model, context, options, writer);
                  if (result.kind === "failed") {
                    message.errorMessage = result.error instanceof Error ? result.error.message : String(result.error);
                    if (!result.aborted) recordFailure(agent, message, result.error, sessionId, noticeContext);
                    writer.fail(result.aborted);
                  }
                } catch (error) {
                  message.errorMessage = error instanceof Error ? error.message : String(error);
                  writer.fail(options.signal?.aborted === true);
                } finally {
                  writer.end();
                }
              })();
              return stream;
            }
            sessionLog().write("host-cap-full", { liveHosts: liveHostCount(agent.id) });
          } else {
            sessionLog().write("side-request", { parentSessionId: options.parentSessionId ?? null, tools: context.tools?.length ?? 0 });
          }
        }
        void (async () => {
          const outerSignal = options.signal;
          const acpController = new AbortController();
          const relayAbort = () => acpController.abort(outerSignal?.reason);
          let bridge: OmpToolBridge | undefined;
          let pendingToolCall: OmpToolRequest | undefined;
          const streamIdleTimeoutMs = getStreamIdleTimeoutMs();
          let watchdog: ReturnType<typeof setTimeout> | undefined;
          let stalled = false;
          const contextUsage: ContextUsageState = {};
          if (outerSignal?.aborted) relayAbort();
          else outerSignal?.addEventListener("abort", relayAbort, { once: true });
          try {
            const tools = context.tools ?? [];
            const systemPrompt = composeOmpSystemPrompt(context, tools.length > 0);
            const useOmpSystemPrompt = shouldUseOmpSystemPrompt(agent, systemPrompt);
            const prompt = flattenPrompt(context, tools.length > 0, useOmpSystemPrompt);
            if (!prompt) throw new Error("ACP provider received an empty prompt");
            if (agent.capabilities?.kiroAgentMode) {
              try {
                if (ensureKiroAgentFile().written) sessionLog().write("kiro-agent-file", { written: true });
              } catch (error) {
                sessionLog().write("kiro-agent-file-failed", { error: error instanceof Error ? error.message : String(error) });
              }
            }
            try {
              await withAcp(agent, options.cwd || process.cwd(), acpController.signal, async (ctx, capabilities) => {
                if (tools.length > 0) {
                  bridge = await createOmpToolBridge(tools, call => {
                    if (pendingToolCall || outerSignal?.aborted) return;
                    pendingToolCall = call;
                    acpController.abort();
                  }, capabilities.mcpCapabilities?.http ? "http" : "stdio");
                }
                const builder = ctx.buildSession({
                  cwd: options.cwd || process.cwd(), mcpServers: [],
                  ...(agent.capabilities?.limitRecognition ? { _meta: CLAUDE_CODE_SESSION_META } : {}),
                });
                if (bridge) builder.withMcpServer(bridge.mcpServer);
                const session = await builder.start({ cancellationSignal: acpController.signal });
                const armWatchdog = () => {
                  clearTimeout(watchdog);
                  if (streamIdleTimeoutMs === undefined || pendingToolCall) return;
                  watchdog = setTimeout(() => {
                    stalled = true;
                    sessionLog().write("stream-stalled", { timeoutMs: streamIdleTimeoutMs });
                    void ctx.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId }).catch(() => {});
                    acpController.abort();
                  }, streamIdleTimeoutMs);
                };
                armWatchdog();
                try {
                  if (agent.capabilities?.kiroAgentMode) {
                    await lockKiroMode(
                      session.newSessionResponse.configOptions,
                      (configId, value) => ctx.request(acp.methods.agent.session.setConfigOption, {
                        sessionId: session.sessionId, configId, value,
                      }, { cancellationSignal: acpController.signal }),
                      (event, data) => sessionLog().write(event, data),
                    );
                  }
                  const modelOption = session.newSessionResponse.configOptions?.find(option => option.type === "select" && (option.category === "model" || option.id === "model"));
                  if (selectedModel && modelOption?.type === "select") {
                    await ctx.request(acp.methods.agent.session.setConfigOption, {
                      sessionId: session.sessionId, configId: modelOption.id, value: selectedModel,
                    }, { cancellationSignal: acpController.signal });
                  }
                  const run = session.prompt(prompt, { cancellationSignal: acpController.signal });
                  // Kiro: the model's window, learned from updates after the model's first output (before it, Kiro
                  // sizes its context for a default model).
                  let sawModelOutput = false;
                  let learnedWindow: number | undefined;
                  const updates = (async () => {
                    for (;;) {
                      const event = await session.nextUpdate();
                      armWatchdog();
                      if (event.kind === "stop") return;
                      const update = event.update;
                      if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk"
                        || update.sessionUpdate === "tool_call") sawModelOutput = true;
                      if (update.sessionUpdate === "session_info_update" && agent.capabilities?.kiroAgentMode && sawModelOutput) {
                        learnedWindow = learnedKiroWindow(update) ?? learnedWindow;
                      }
                      if (update.sessionUpdate === "session_info_update" && agent.capabilities?.kiroAgentMode) {
                        // A fresh session per request, so its running total is this request's credits.
                        const credits = kiroSessionCredits(update);
                        if (credits !== undefined) message.usage.credits = { cost: credits };
                      }
                      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") append("text", update.content.text);
                      else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text") append("thinking", update.content.text);
                      else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") append("text", toolNotice({ sessionUpdate: update.sessionUpdate, title: update.title, status: update.status }));
                      else if (update.sessionUpdate === "usage_update") {
                        if (Number.isInteger(update.size) && update.size > 0) observedContextWindows.set(observedModelId, update.size);
                        if (agent.capabilities?.tokenUsage) applyContextUsage(message.usage, update, contextUsage);
                        else if (Number.isInteger(update.used) && update.used >= 0) message.usage.contextTokens = update.used;
                        if (!agent.capabilities?.tokenUsage && update.cost && Number.isFinite(update.cost.amount) && update.cost.amount >= 0) {
                          if (update.cost.currency.toUpperCase() === "USD") message.usage.cost.total = update.cost.amount;
                          else if (update.cost.currency.toLowerCase() === "credits") message.usage.credits = { cost: update.cost.amount };
                        }
                      }
                    }
                  })();
                  const [result] = await Promise.all([run, updates]);
                  if (learnedWindow !== undefined && typeof model.contextWindow === "number") {
                    recordLearnedWindow(agent, observedModelId, learnedWindow, model.contextWindow, sessionId, sessionLog(), noticeContext);
                  }
                  if (result.stopReason === "cancelled") throw new Error("ACP agent cancelled the turn");
                  if (result.stopReason === "refusal") throw new Error("ACP agent refused the prompt");
                  if (agent.capabilities?.tokenUsage) {
                    const usage = mapPromptUsage((result as { usage?: unknown }).usage, model);
                    if (usage) Object.assign(message.usage, usage);
                  }
                  // ACP max_turn_requests is an agent-side request limit, not an OMP tool call.
                  message.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
                } finally {
                  clearTimeout(watchdog);
                  session.dispose();
                }
              }, async params => {
                if (!agent.capabilities?.bridgeOnlyPermissions) return allowPermissionRequest(params.options);
                const { response, allowed } = allowBridgePermission(params);
                if (!allowed) sessionLog().write("permission-denied", { title: params.toolCall.title ?? null, kind: params.toolCall.kind ?? null });
                return response;
              }, useOmpSystemPrompt ? systemPrompt : undefined);
            } catch (error) {
              if (!pendingToolCall || outerSignal?.aborted) throw error;
            }
            if (agent.capabilities?.limitRecognition && !pendingToolCall) {
              const finalText = writer.text();
              const verdict = classifyFinalText(finalText);
              if (verdict.kind === "usage-limit") throw new LimitReplyError(verdict, finalText);
            }
            if (pendingToolCall) writer.toolCall(pendingToolCall);
            writer.finish(message.stopReason === "length" || message.stopReason === "toolUse" ? message.stopReason : "stop");
          } catch (error) {
            const aborted = outerSignal?.aborted === true;
            message.errorMessage = stalled && streamIdleTimeoutMs !== undefined
              ? stallError(streamIdleTimeoutMs)
              : error instanceof Error ? error.message : String(error);
            if (!aborted && !stalled) recordFailure(agent, message, error, options.sessionId, noticeContext);
            writer.fail(aborted);
          } finally {
            outerSignal?.removeEventListener("abort", relayAbort);
            await bridge?.close();
            writer.end();
          }
        })();
        return stream;
      },
    });
  }
}

export const __testing = {
  readAgents, agentDirectory, agentEnvironment, recordLimitVerdict, inputDuringHoldNotice, AgentRunError, LimitReplyError, agentModel, findCatalogModel, getRuntimeModelMetadata, readCodeBuddyRuntimeModels, readOpenCodeRuntimeModels,
  codeBuddyLocalStorageDirectory, currentModelProvider,
  flattenPrompt, promptInstructions, composeOmpSystemPrompt, shouldUseOmpSystemPrompt, prepareAgentLaunch, toolNotice, allowPermissionRequest, createOmpToolBridge,
};
