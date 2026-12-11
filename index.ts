import * as acp from "@agentclientprotocol/sdk";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionAPI, ExtensionContext, ExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
  AgentRunError, agentEnvironment, allowPermissionRequest, prepareAgentLaunch, shouldUseOmpSystemPrompt, withAcp,
} from "./src/agent-process";
import {
  API, CLAUDE_CODE_SESSION_META, DEFAULT_WEEKLY_STOP_THRESHOLD_MS, agentDirectory, readAgents, type AgentConfig,
} from "./src/config";
import { createAssistantWriter } from "./src/assistant-writer";
import { agentErrorTexts, applyLimitVerdict, classifyAgentFailure, classifyFinalText, type LimitVerdict } from "./src/limit-classifier";
import {
  agentModel, codeBuddyLocalStorageDirectory, currentModelProvider, discover, findCatalogModel, getRuntimeModelMetadata,
  readAgentRuntimeModelMetadata, readCodeBuddyRuntimeModels, readOpenCodeRuntimeModels,
} from "./src/model-catalog";
import { composeOmpSystemPrompt, flattenPrompt, promptInstructions, toolNotice } from "./src/prompt-render";
import { openSessionLog, type SessionLog } from "./src/session-log";
import { createOmpToolBridge, type OmpToolBridge, type OmpToolRequest } from "./src/tool-bridge";
import { applyContextUsage, mapPromptUsage, type ContextUsageState } from "./src/usage-mapper";

/** A run that ended normally with a usage-limit text as its reply. */
class LimitReplyError extends Error {
  constructor(readonly verdict: LimitVerdict, text: string) {
    super(text);
    this.name = "LimitReplyError";
  }
}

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
    const observedContextWindows = new Map<string, number>();
    const runtimeModels = readAgentRuntimeModelMetadata(agent);
    const initial = [agentModel(agent, agent.id, agent.name, false, undefined, undefined, getRuntimeModelMetadata(agent, agent.id, runtimeModels))];
    pi.registerProvider(`acp-${agent.id}`, {
      api: API,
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
        void (async () => {
          const outerSignal = options.signal;
          const acpController = new AbortController();
          const relayAbort = () => acpController.abort(outerSignal?.reason);
          let bridge: OmpToolBridge | undefined;
          let pendingToolCall: OmpToolRequest | undefined;
          const contextUsage: ContextUsageState = {};
          if (outerSignal?.aborted) relayAbort();
          else outerSignal?.addEventListener("abort", relayAbort, { once: true });
          try {
            const tools = context.tools ?? [];
            const systemPrompt = composeOmpSystemPrompt(context, tools.length > 0);
            const useOmpSystemPrompt = shouldUseOmpSystemPrompt(agent, systemPrompt);
            const prompt = flattenPrompt(context, tools.length > 0, useOmpSystemPrompt);
            if (!prompt) throw new Error("ACP provider received an empty prompt");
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
                try {
                  const modelOption = session.newSessionResponse.configOptions?.find(option => option.type === "select" && (option.category === "model" || option.id === "model"));
                  if (selectedModel && modelOption?.type === "select") {
                    await ctx.request(acp.methods.agent.session.setConfigOption, {
                      sessionId: session.sessionId, configId: modelOption.id, value: selectedModel,
                    }, { cancellationSignal: acpController.signal });
                  }
                  const run = session.prompt(prompt, { cancellationSignal: acpController.signal });
                  const updates = (async () => {
                    for (;;) {
                      const event = await session.nextUpdate();
                      if (event.kind === "stop") return;
                      const update = event.update;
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
                  if (result.stopReason === "cancelled") throw new Error("ACP agent cancelled the turn");
                  if (result.stopReason === "refusal") throw new Error("ACP agent refused the prompt");
                  if (agent.capabilities?.tokenUsage) {
                    const usage = mapPromptUsage((result as { usage?: unknown }).usage, model);
                    if (usage) Object.assign(message.usage, usage);
                  }
                  // ACP max_turn_requests is an agent-side request limit, not an OMP tool call.
                  message.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
                } finally { session.dispose(); }
              }, async params => allowPermissionRequest(params.options), useOmpSystemPrompt ? systemPrompt : undefined);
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
            message.errorMessage = error instanceof Error ? error.message : String(error);
            if (!aborted && agent.capabilities?.limitRecognition) {
              recordLimitVerdict(agent, message, error, options.sessionId, noticeContext);
            }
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
  readAgents, agentDirectory, agentEnvironment, recordLimitVerdict, AgentRunError, LimitReplyError, agentModel, findCatalogModel, getRuntimeModelMetadata, readCodeBuddyRuntimeModels, readOpenCodeRuntimeModels,
  codeBuddyLocalStorageDirectory, currentModelProvider,
  flattenPrompt, promptInstructions, composeOmpSystemPrompt, shouldUseOmpSystemPrompt, prepareAgentLaunch, toolNotice, allowPermissionRequest, createOmpToolBridge,
};
