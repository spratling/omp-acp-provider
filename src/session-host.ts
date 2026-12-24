import { randomUUID } from "node:crypto";
import * as acp from "@agentclientprotocol/sdk";
import type { Message, Model as OmpModel, ProviderSessionState, Tool as OmpTool, Usage } from "@oh-my-pi/pi-ai";
import {
  AgentRunError, allowBridgePermission, startAgent, type AgentProcess,
} from "./agent-process";
import { profileFor, type AgentProfile, type ContextPercentState, type ToolCallUpdate } from "./agent-profile";
import type { AssistantWriter } from "./assistant-writer";
import type { AgentConfig } from "./config";
import { classifyFinalText, LimitReplyError } from "./limit-classifier";
import {
  clear, planRequest, recordReseed, recordStep, systemKeyOf, toolsKeyOf, type HostLedger, type HostState, type ReseedReason,
} from "./ledger";
import { findModelOption, selectModel } from "./model-catalog";
import { composeOmpSystemPrompt, inputPromptBlocks, sendableBlocks, type PromptBlock } from "./prompt-render";
import type { SessionLog } from "./session-log";
import { createHoldToolBridge, mcpToolContent, type HeldCall, type HoldToolBridge } from "./tool-bridge";
import { applyContextUsage, mapPromptUsage, scaledContextTokens, type ContextUsageState } from "./usage-mapper";

/** The characters of a tool result's text blocks together; images don't count. */
function toolResultChars(content: readonly unknown[] | string): number {
  if (typeof content === "string") return content.length;
  let chars = 0;
  for (const block of content) {
    const text = (block as { type?: unknown; text?: unknown } | null);
    if (text?.type === "text" && typeof text.text === "string") chars += text.text.length;
  }
  return chars;
}

/** JSON with object keys sorted at every level, so equal arguments compare equal whatever their key order. */
function argsKeyOf(value: unknown): string {
  const sorted = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sorted);
    if (typeof item !== "object" || item === null) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted((item as Record<string, unknown>)[key])]));
  };
  return JSON.stringify(sorted(value ?? {}));
}

const isTerminalStatus = (status: string | null | undefined) => status === "completed" || status === "failed";

/** A host that has served only one request closes after this long idle. */
export const FIRST_REQUEST_IDLE_MS = 5 * 60 * 1000;
/** At most this many live hosts per agent. */
export const MAX_LIVE_HOSTS_PER_AGENT = 2;
/** How long an abort waits for the run to stop before stopping the process. */
export const CANCEL_WAIT_MS = 5000;
/** How long a Kiro handover may take from the answer to sending the input before it restarts with `handover-timeout`. */
export const HANDOVER_TIMEOUT_MS = 5000;
export const SUPERSEDED_ERROR = "Superseded: new input arrived while this step was running.";

export const OVERLAP_ERROR = "ACP provider: another request for this OMP session is still running";
export const CLOSED_ERROR = "ACP provider: session closed";

export function stallError(timeoutMs: number): string {
  const minutes = timeoutMs / 60_000;
  return `ACP provider: no update from the agent for ${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} minutes`;
}

export type StepModel = Pick<OmpModel, "id" | "cost" | "contextWindow">;
export type StepContext = { systemPrompt?: string | string[]; messages: readonly unknown[]; tools?: readonly OmpTool[] };
export type StepOptions = { signal?: AbortSignal };
export type StepResult = { kind: "done" } | { kind: "failed"; error: unknown; aborted: boolean };

export type SessionHostOptions = {
  agent: AgentConfig;
  sessionId: string;
  cwd: string;
  log: SessionLog;
  holdLimitMs: number;
  idleTimeoutMs: number;
  firstRequestIdleMs?: number;
  /** No watchdog when undefined. */
  streamIdleTimeoutMs?: number;
  cancelWaitMs?: number;
  /** Keepalive interval of held calls. */
  keepaliveMs?: number;
  /** Records the context size `usage_update` reports, as the one-shot path does. */
  onContextWindow?: (modelId: string, size: number) => void;
  /** Called once when the host closes, to remove it from its store. */
  onClosed?: (host: SessionHost) => void;
  /** What differs between agents; defaults to `profileFor(agent)`. */
  profile?: AgentProfile;
  /** Called on every reseed, with the agent's last context percentage in the session being replaced, if any. */
  onReseed?: (reason: ReseedReason, contextPercent: number | undefined) => void;
  /** The handover's limit, `HANDOVER_TIMEOUT_MS` by default. For tests. */
  handoverTimeoutMs?: number;
};

type Outcome =
  | { kind: "toolUse"; call: HeldCall }
  | { kind: "end"; stopReason: "stop" | "length" }
  | { kind: "error"; error: unknown; aborted?: boolean }
  | { kind: "reseed"; reason: ReseedReason };

type CurrentStep = {
  writer: AssistantWriter;
  resolve: (outcome: Outcome) => void;
  settled: boolean;
};

type ActiveSession = Awaited<ReturnType<acp.SessionBuilder["start"]>>;

/** A bridged ACP tool call, by `toolCallId`, as Kiro's updates describe it. */
type BridgedCall = { name: string; argsKey: string; status?: string; seq: number };

type HandoverOutcome = "sent" | "run-ended" | "timeout" | "refused" | "first-failed" | "aborted";

/**
 * A Kiro handover in progress: the held call was answered, and the input waits until Kiro confirms the call and its
 * step stops. See Technical Plan section 3 of `plans/kiro-steering-handover-design.md`.
 */
type HandoverRecord = {
  generation: number;
  ompToolCallId: string | undefined;
  tool: string;
  /** The matched ACP id, or null when no ACP tool call matched. */
  toolCallId: string | null;
  phase: "awaiting-terminal" | "cancelling" | "sent";
  input: PromptBlock[];
  answeredAt: number;
  timer?: ReturnType<typeof setTimeout>;
  terminalStatus: string | null;
  terminalMs: number | null;
  sendMs: number | null;
  firstStopReason: string | null;
  droppedTextChars: number;
  droppedThinkingChars: number;
  refusedCalls: number;
  /** Tool-call ids seen before the input was sent: their late updates don't count as the input prompt starting. */
  idsBeforeSend: Set<string>;
  /** Set when the input is sent; written when the record finishes. */
  outcome?: "sent" | "run-ended";
};

const ZERO_COUNTS = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };

function selectedModelOf(agent: AgentConfig, modelId: string): string | undefined {
  return modelId.startsWith(`${agent.id}/`) ? modelId.slice(agent.id.length + 1) : undefined;
}

/**
 * One persistent ACP session for one OMP session and agent: its agent process, ACP session,
 * hold-mode tool bridge and ledger. What differs between agents is in its `AgentProfile`.
 * See "Stage 3: Persistent sessions" in the design. Input during a held call is handed over in the same session:
 * Claude's at once, as a second prompt (`#handoverPending`); Kiro's through the sequence of decision H1 (`#handover`).
 */
export class SessionHost implements ProviderSessionState {
  readonly sessionId: string;
  readonly agentId: string;
  state: HostState = "closed";
  readonly ledger: HostLedger = {};
  requests = 0;
  /** Requests that carry new input (last message not a tool result): the author's messages. */
  turns = 0;
  lastUsed = 0;

  #options: SessionHostOptions;
  #profile: AgentProfile;
  #contextPercent: ContextPercentState = { compacted: false };
  /** The ACP session's running credit total, and how much of it earlier steps reported. */
  #credits = { total: 0, reported: 0 };
  /** Credits a replaced session used that no step reported yet. */
  #unreportedCredits = 0;
  #closed = false;
  #generation = 0;
  /**
   * Set while an agent is starting or the resume path selects a model: steps a teardown or an abort must be able to
   * stop, since no prompt is outstanding yet. `#teardown` aborts it, which also stops a process still in `initialize`.
   */
  #startup?: AbortController;
  #process?: AgentProcess;
  #session?: ActiveSession;
  #bridge?: HoldToolBridge;
  #model: string | undefined;
  /** The OMP model id of the latest request, for the `images` log event. */
  #modelId = "";
  /**
   * The model option's value when the session was created: the agent's default, which the bare model returns to.
   * Undefined for an agent without model choices, and when the session started before the agent's list had loaded.
   */
  #defaultModel: string | undefined;
  #outstanding = 0;
  /** Claude's handover: input was sent as a second prompt while the held call's run went on. */
  #handoverPending = false;
  /** Kiro's handover, from the answer to the input prompt's first output. */
  #handover?: HandoverRecord;
  /** Bridged ACP tool calls of the current run, for matching the held call. */
  #bridgedCalls = new Map<string, BridgedCall>();
  #bridgedSeq = 0;
  #agentVersionRequested = false;
  #agentVersion?: string;
  #runUsage: Record<string, number> | undefined;
  #runIdle?: ReturnType<typeof Promise.withResolvers<void>>;
  #held?: { call: HeldCall; ompId?: string };
  #queue: HeldCall[] = [];
  #holdTimers = new Map<HeldCall, ReturnType<typeof setTimeout>>();
  #current?: CurrentStep;
  #buffer: { kind: "text" | "thinking"; text: string }[] = [];
  #contextUsage: ContextUsageState = {};
  #idleTimer?: ReturnType<typeof setTimeout>;
  #watchdog?: ReturnType<typeof setTimeout>;
  #aborting = false;
  #observedModelId: string;

  constructor(options: SessionHostOptions) {
    this.#options = options;
    this.#profile = options.profile ?? profileFor(options.agent);
    this.sessionId = options.sessionId;
    this.agentId = options.agent.id;
    this.#observedModelId = options.agent.id;
  }

  /** A request is streaming, a run is active, or a call is held. */
  get busy(): boolean {
    return this.#current !== undefined || this.#outstanding > 0 || this.#held !== undefined;
  }

  get callHeld(): boolean {
    return this.#held !== undefined;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** The process id of the live agent, if any. */
  get pid(): number | undefined {
    return this.#process?.hasExited ? undefined : this.#process?.pid;
  }

  /** One OMP request on the persistent path. Writes the stream; on failure the caller writes the error. */
  async step(model: StepModel, context: StepContext, options: StepOptions, writer: AssistantWriter): Promise<StepResult> {
    if (this.#current) {
      this.#options.log.write("overlapping-request", {});
      return { kind: "failed", error: new Error(OVERLAP_ERROR), aborted: false };
    }
    if (this.#closed) return { kind: "failed", error: new Error(CLOSED_ERROR), aborted: false };
    this.requests += 1;
    this.lastUsed = Date.now();
    this.#clearIdleTimer();
    const messages = context.messages as Message[];
    if ((messages.at(-1) as { role?: string } | undefined)?.role !== "toolResult") this.turns += 1;
    this.#modelId = model.id;
    const selected = selectedModelOf(this.#options.agent, model.id);
    this.#observedModelId = selected ?? this.#options.agent.id;
    let outcomeWaiter = Promise.withResolvers<Outcome>();
    const current: CurrentStep = { writer, settled: false, resolve: () => {} };
    const bind = () => {
      outcomeWaiter = Promise.withResolvers<Outcome>();
      current.settled = false;
      current.resolve = outcome => {
        if (current.settled) return;
        current.settled = true;
        outcomeWaiter.resolve(outcome);
      };
    };
    bind();
    this.#current = current;
    const onAbort = () => { void this.#abort(new Error("Request aborted"), true); };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    let outcome: Outcome;
    try {
      // A request aborted before it started sends nothing and starts no agent.
      if (!current.settled) {
        this.#armWatchdog();
        await this.#begin(model, context, messages, selected);
      }
      for (;;) {
        this.#armWatchdog();
        outcome = await outcomeWaiter.promise;
        if (outcome.kind !== "reseed") break;
        bind();
        this.#armWatchdog();
        await this.#reseed(outcome.reason, model, context, messages, selected);
      }
    } catch (error) {
      // An abort, stall or close that ended the request first keeps its outcome (and `aborted`).
      current.resolve({ kind: "error", error });
      const settled = await outcomeWaiter.promise;
      outcome = settled.kind === "reseed" ? { kind: "error", error } : settled;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.#clearWatchdog();
    }

    let result: StepResult;
    if (outcome.kind === "toolUse") {
      const ompId = randomUUID();
      this.#held = { call: outcome.call, ompId };
      this.#reportContext(writer.message.usage, model);
      writer.toolCall({ name: outcome.call.name, arguments: outcome.call.arguments }, ompId);
      recordStep(this.ledger, messages, writer.message as Message, ompId);
      this.#options.log.write("hold-start", { tool: outcome.call.name, ompToolCallId: ompId, toolCallId: this.#matchHeld(outcome.call) });
      writer.finish("toolUse");
      result = { kind: "done" };
    } else if (outcome.kind === "end") {
      this.#reportContext(writer.message.usage, model);
      if (this.#options.agent.capabilities?.tokenUsage) {
        const usage = mapPromptUsage(this.#runUsage, model);
        if (usage) Object.assign(writer.message.usage, usage);
        this.#options.log.write("run-usage", { usage: this.#runUsage ?? null });
      }
      this.#runUsage = undefined;
      const verdict = this.#options.agent.capabilities?.limitRecognition ? classifyFinalText(writer.text()) : { kind: "other" as const };
      if (verdict.kind === "usage-limit") {
        clear(this.ledger);
        result = { kind: "failed", error: new LimitReplyError(verdict, writer.text()), aborted: false };
      } else {
        recordStep(this.ledger, messages, writer.message as Message);
        writer.finish(outcome.stopReason);
        result = { kind: "done" };
      }
    } else {
      clear(this.ledger);
      result = { kind: "failed", error: outcome.error, aborted: outcome.aborted === true };
    }
    this.#current = undefined;
    this.#armIdleTimer();
    return result;
  }

  /** Plans the request and sends what it needs. Resolves the step's outcome directly for a queued sibling call. */
  async #begin(model: StepModel, context: StepContext, messages: Message[], selected: string | undefined): Promise<void> {
    const systemPrompt = composeOmpSystemPrompt(context as Parameters<typeof composeOmpSystemPrompt>[0], true);
    const plan = planRequest(messages, {
      model: selected ?? "", systemKey: systemKeyOf(systemPrompt), toolsKey: toolsKeyOf(context.tools ?? []),
    }, this.ledger, {
      state: this.state, callHeld: this.#held !== undefined, model: this.#model ?? "", compacted: this.#contextPercent.compacted,
    });
    if (plan.kind === "reseed") {
      await this.#reseed(plan.reason, model, context, messages, selected);
      return;
    }
    if (selected === undefined && this.#model !== undefined && this.#defaultModel === undefined) {
      // The session started before its model list loaded, so the default to go back to is unknown: a new session has it.
      await this.#reseed("model-changed", model, context, messages, selected);
      return;
    }
    const held = this.#held;
    if (plan.toolResult && (!held || held.ompId !== plan.toolResult.toolCallId || !held.call.open)) {
      await this.#reseed("run-failed", model, context, messages, selected);
      return;
    }
    const maxResultChars = this.#profile.maxToolResultChars;
    if (plan.toolResult && maxResultChars !== undefined && toolResultChars(plan.toolResult.content) > maxResultChars) {
      this.#options.log.write("result-too-large", { chars: toolResultChars(plan.toolResult.content), limit: maxResultChars });
      await this.#reseed("result-too-large", model, context, messages, selected);
      return;
    }
    const withInput = plan.toolResult !== undefined && plan.input.length > 0;
    if (withInput && this.#queue.length > 0) {
      await this.#reseed("input-with-siblings", model, context, messages, selected);
      return;
    }
    if (withInput && this.#profile.inputDuringHold === "reseed") {
      await this.#reseed("input-during-hold", model, context, messages, selected);
      return;
    }
    const handover = withInput && this.#profile.inputDuringHold === "handover";
    this.#options.log.write("plan", {
      kind: "resume", toolResult: plan.toolResult !== undefined, inputs: plan.input.length, queued: this.#queue.length,
      ...(handover ? { handover: true } : {}),
    });
    this.#flushBuffer();
    if (plan.toolResult && held) {
      this.#clearHoldTimer(held.call);
      held.call.respond({ content: mcpToolContent(plan.toolResult.content), isError: plan.toolResult.isError });
      this.#held = undefined;
      this.#options.log.write("hold-end", { tool: held.call.name, ompToolCallId: held.ompId, isError: plan.toolResult.isError });
      if (plan.input.length > 0) {
        if (handover) {
          this.#startHandover(held, inputPromptBlocks(plan.input));
          return;
        }
        this.#handoverPending = true;
        this.#sendPrompt(inputPromptBlocks(plan.input));
        return;
      }
      const next = this.#queue.shift();
      if (next) {
        this.#held = { call: next };
        this.#options.log.write("next-queued-call", { tool: next.name });
        this.#current?.resolve({ kind: "toolUse", call: next });
      }
      return;
    }
    if (this.#outstanding > 0) {
      await this.#reseed("run-failed", model, context, messages, selected);
      return;
    }
    if (selected !== this.#model) {
      // Under `#startup`, so an abort or stall while the agent doesn't answer tears the session down, which also
      // rejects the pending request; the next request reseeds.
      const startup = new AbortController();
      this.#startup = startup;
      this.#armWatchdog();
      try {
        await this.#setModel(selected);
      } finally {
        if (this.#startup === startup) this.#startup = undefined;
      }
      if (!this.#current || this.#current.settled) return;
    }
    this.#sendPrompt(inputPromptBlocks(plan.input));
  }

  async #reseed(reason: ReseedReason, model: StepModel, context: StepContext, messages: Message[], selected: string | undefined): Promise<void> {
    this.#options.log.write("plan", { kind: "reseed", reason });
    const contextPercent = this.#contextPercent.percent;
    this.#contextPercent = { compacted: false };
    this.#unreportedCredits += this.#credits.total - this.#credits.reported;
    this.#credits = { total: 0, reported: 0 };
    this.#options.onReseed?.(reason, contextPercent);
    await this.#teardown(`Reseeded: ${reason}`);
    // An abort or close that came while the teardown waited for the old process found no startup to stop.
    if (this.#closed || !this.#current || this.#current.settled) throw new Error(CLOSED_ERROR);
    // Armed here too: a reseed from a tool-result request held a call until the teardown, and the watchdog
    // doesn't run while a call is held.
    this.#armWatchdog();
    const generation = this.#generation;
    const startup = new AbortController();
    this.#startup = startup;
    try {
      const tools = [...(context.tools ?? [])];
      const systemPrompt = composeOmpSystemPrompt(context as Parameters<typeof composeOmpSystemPrompt>[0], true);
      this.#profile.prepare?.({ agent: this.#options.agent, log: this.#options.log });
      const bridge = await createHoldToolBridge(tools, {
        onCall: call => this.#onCall(generation, call),
        onCallDropped: call => this.#onCallDropped(generation, call),
        ...(this.#options.keepaliveMs === undefined ? {} : { keepaliveMs: this.#options.keepaliveMs }),
      });
      if (generation !== this.#generation || this.#closed) {
        await bridge.close();
        throw new Error(CLOSED_ERROR);
      }
      this.#bridge = bridge;
      const agentProcess = await startAgent(this.#options.agent, this.#options.cwd, {
        detached: true,
        log: this.#options.log,
        signal: startup.signal,
        onPermission: async params => {
          const { response, allowed } = allowBridgePermission(params);
          const meta = (params.toolCall as { _meta?: unknown })._meta;
          this.#options.log.write(allowed ? "permission-allowed" : "permission-denied", {
            title: params.toolCall.title ?? null,
            kind: params.toolCall.kind ?? null,
            options: params.options.map(option => option.kind),
            ...(meta === undefined ? {} : { meta }),
          });
          return response;
        },
      });
      if (generation !== this.#generation || this.#closed) {
        await agentProcess.stop();
        throw new Error(CLOSED_ERROR);
      }
      this.#process = agentProcess;
      this.#options.log.write("process-start", { pid: agentProcess.pid ?? null });
      if (agentProcess.agentInfo) {
        this.#options.log.write("agent-version", { name: agentProcess.agentInfo.name, version: agentProcess.agentInfo.version });
      } else if (!this.#agentVersionRequested && this.#profile.agentVersion) {
        // kiro-cli sends no agentInfo; its version is read once per host, without holding up the session.
        this.#agentVersionRequested = true;
        void this.#profile.agentVersion(this.#options.agent).then(version => {
          if (typeof version !== "string") return;
          this.#agentVersion = version;
          this.#options.log.write("agent-version", { agent: this.#options.agent.id, version, source: "cli" });
        }).catch(() => undefined);
      }
      void agentProcess.exited.then(exit => this.#onExit(generation, exit));
      const builder = agentProcess.connection.agent.buildSession({
        cwd: this.#options.cwd,
        ...this.#profile.sessionParams({
          bridge, systemPrompt, contextWindow: model.contextWindow, holdLimitMs: this.#options.holdLimitMs,
        }),
      });
      const session = await builder.start();
      if (generation !== this.#generation) {
        session.dispose();
        throw new Error(CLOSED_ERROR);
      }
      this.#session = session;
      this.#options.log.write("session-created", { acpSessionId: session.sessionId });
      await this.#profile.afterSessionCreated({
        agent: this.#options.agent, connection: agentProcess.connection.agent, sessionId: session.sessionId,
        newSession: session.newSessionResponse, log: this.#options.log,
      });
      if (generation !== this.#generation) throw new Error(CLOSED_ERROR);
      this.#defaultModel = findModelOption(session.newSessionResponse.configOptions ?? [])?.currentValue;
      this.#model = undefined;
      this.state = "open";
      recordReseed(this.ledger, systemKeyOf(systemPrompt), toolsKeyOf(tools));
      void this.#readUpdates(generation, session);
      if (selected !== undefined) await this.#setModel(selected);
      if (generation !== this.#generation) throw new Error(CLOSED_ERROR);
      this.#sendPrompt(this.#profile.seedBlocks(systemPrompt, messages));
    } catch (error) {
      // A failed start stops what it created at once; a teardown that cancelled it already did.
      if (generation === this.#generation) await this.#teardown("Startup failed", "dead");
      throw error;
    } finally {
      if (this.#startup === startup) this.#startup = undefined;
    }
  }

  /** Selects `selected`, or for the bare model (undefined) after an explicit one, the model the session started with. */
  async #setModel(selected: string | undefined): Promise<void> {
    if (!this.#session || !this.#process) return;
    const value = selected ?? (this.#model !== undefined ? this.#defaultModel : undefined);
    if (value === undefined) return;
    const session = this.#session;
    const connection = this.#process.connection.agent;
    const set = await selectModel(this.#options.agent, session.newSessionResponse.configOptions, value,
      (configId, modelValue) => connection.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId, configId, value: modelValue,
      }));
    if (!set) return;
    this.#model = selected;
    this.#options.log.write("model-set", { model: value, ...(selected === undefined ? { restored: true } : {}) });
  }

  #sendPrompt(blocks: PromptBlock[]): void {
    if (!this.#session) throw new Error("ACP provider: no ACP session");
    this.#outstanding += 1;
    this.#runIdle ??= Promise.withResolvers<void>();
    const sendable = sendableBlocks(blocks, this.#process?.agentCapabilities, this.#options.log, { path: "persistent", model: this.#modelId });
    this.#session.prompt(sendable as Parameters<ActiveSession["prompt"]>[0]).catch(() => { /* read from the update queue */ });
  }

  async #readUpdates(generation: number, session: ActiveSession): Promise<void> {
    for (;;) {
      let event: Awaited<ReturnType<ActiveSession["nextUpdate"]>>;
      try {
        event = await session.nextUpdate();
      } catch (error) {
        if (generation !== this.#generation) return;
        if (this.#process?.connection.signal.aborted || this.#process?.hasExited) return;
        this.#onPromptFailed(error);
        continue;
      }
      if (generation !== this.#generation) return;
      if (event.kind === "stop") this.#onPromptStopped(event.response);
      else this.#onUpdate(event.update);
    }
  }

  #addRunUsage(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const total = this.#runUsage ?? { ...ZERO_COUNTS };
    let found = false;
    for (const key of Object.keys(ZERO_COUNTS)) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        total[key] = (total[key] ?? 0) + value;
        found = true;
      }
    }
    if (found) this.#runUsage = total;
  }

  #runEnded(): void {
    this.#outstanding = 0;
    this.#handoverPending = false;
    this.#bridgedCalls.clear();
    this.#runIdle?.resolve();
    this.#runIdle = undefined;
  }

  #onPromptStopped(response: acp.PromptResponse): void {
    const handover = this.#handover;
    if (handover && handover.phase !== "sent" && !this.#aborting && handover.generation === this.#generation) {
      // Kiro's step stopped, after the cancel or on its own: send the input in the same session. The run goes on.
      this.#outstanding = Math.max(0, this.#outstanding - 1);
      this.#addRunUsage((response as { usage?: unknown }).usage);
      handover.firstStopReason = response.stopReason;
      handover.sendMs = Date.now() - handover.answeredAt;
      handover.outcome = handover.phase === "cancelling" ? "sent" : "run-ended";
      clearTimeout(handover.timer);
      handover.phase = "sent";
      if (handover.toolCallId) this.#bridgedCalls.delete(handover.toolCallId);
      this.#sendPrompt(handover.input);
      return;
    }
    this.#finishHandover();
    this.#outstanding = Math.max(0, this.#outstanding - 1);
    this.#addRunUsage((response as { usage?: unknown }).usage);
    if (this.#outstanding > 0) {
      this.#options.log.write("prompt-handed-over", { stopReason: response.stopReason });
      return;
    }
    this.#runEnded();
    if (this.#aborting) return;
    this.#failOpenCalls("The run ended before the tool result arrived.");
    const current = this.#current;
    if (!current) {
      this.#options.log.write("run-ended-between-requests", { stopReason: response.stopReason });
      this.#armIdleTimer();
      return;
    }
    if (response.stopReason === "cancelled") current.resolve({ kind: "error", error: new Error("ACP agent cancelled the turn") });
    else if (response.stopReason === "refusal") current.resolve({ kind: "error", error: new Error("ACP agent refused the prompt") });
    else current.resolve({ kind: "end", stopReason: response.stopReason === "max_tokens" ? "length" : "stop" });
  }

  #onPromptFailed(error: unknown): void {
    const handover = this.#handover;
    if (handover && !this.#aborting && handover.generation === this.#generation) {
      // Kiro refused the input, or its first prompt failed instead of stopping: restart with the result and the input.
      this.#dropHandover(handover.phase === "sent" ? "refused" : "first-failed");
      this.#outstanding = 0;
      this.#options.log.write("handover-refused", { error: error instanceof Error ? error.message : String(error) });
      this.#current?.resolve({ kind: "reseed", reason: "handover-refused" });
      return;
    }
    if (this.#outstanding > 1 && this.#handoverPending) {
      // The agent refused input sent during a held call's run (Claude's handover).
      this.#outstanding -= 1;
      this.#handoverPending = false;
      this.#options.log.write("handover-refused", { error: error instanceof Error ? error.message : String(error) });
      this.#current?.resolve({ kind: "reseed", reason: "handover-refused" });
      return;
    }
    this.#outstanding = Math.max(0, this.#outstanding - 1);
    if (this.#outstanding > 0) return;
    this.#runEnded();
    this.#runUsage = undefined;
    if (this.#aborting) return;
    clear(this.ledger);
    const current = this.#current;
    if (current) {
      this.#failOpenCalls("The run failed before the tool result arrived.");
      current.resolve({ kind: "error", error });
      return;
    }
    this.#options.log.write("run-failed-between-requests", { error: error instanceof Error ? error.message : String(error) });
    this.#failWhileHeld("run failed");
  }

  #onUpdate(update: acp.SessionUpdate): void {
    this.#armWatchdog();
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text") this.#emit("text", update.content.text);
        return;
      case "agent_thought_chunk":
        if (update.content?.type === "text") this.#emit("thinking", update.content.text);
        return;
      case "tool_call":
      case "tool_call_update": {
        this.#trackToolCall(update);
        if (this.#profile.isBridgeCall(update)) return;
        if (update.sessionUpdate === "tool_call") {
          this.#options.log.write("builtin-tool-seen", { title: update.title ?? null, toolName: this.#profile.toolName(update) });
        }
        return;
      }
      case "session_info_update": {
        if (this.#profile.onSessionInfo) {
          const previous = this.#contextPercent;
          this.#contextPercent = this.#profile.onSessionInfo(update, previous);
          if (!previous.compacted && this.#contextPercent.compacted) {
            this.#options.log.write("kiro-compacted", { from: previous.percent ?? null, to: this.#contextPercent.percent ?? null });
          }
        }
        const credits = this.#profile.sessionCredits?.(update);
        if (credits !== undefined && credits >= this.#credits.total) this.#credits.total = credits;
        return;
      }
      case "usage_update": {
        if (Number.isInteger(update.size) && update.size > 0) this.#options.onContextWindow?.(this.#observedModelId, update.size);
        const scratch = { contextTokens: undefined } as unknown as Usage;
        applyContextUsage(scratch, update, this.#contextUsage);
        return;
      }
      default:
        return;
    }
  }

  /**
   * The ACP tool call that is the held MCP call: among bridged calls with its name that are not terminal, the oldest
   * with equal arguments, else the only one with the name; otherwise null.
   */
  #matchHeld(call: HeldCall): string | null {
    const candidates = [...this.#bridgedCalls].filter(([, entry]) => entry.name === call.name && !isTerminalStatus(entry.status))
      .sort(([, a], [, b]) => a.seq - b.seq);
    const argsKey = argsKeyOf(call.arguments);
    const same = candidates.find(([, entry]) => entry.argsKey === argsKey);
    if (same) return same[0];
    return candidates.length === 1 ? candidates[0]![0] : null;
  }

  /** Kiro: the held call was just answered; waits for its terminal update, then cancels Kiro's step (decision H1). */
  #startHandover(held: { call: HeldCall; ompId?: string }, input: PromptBlock[]): void {
    this.#dropHandover("aborted");
    const handover: HandoverRecord = {
      generation: this.#generation, ompToolCallId: held.ompId, tool: held.call.name, toolCallId: this.#matchHeld(held.call),
      phase: "awaiting-terminal", input, answeredAt: Date.now(),
      terminalStatus: null, terminalMs: null, sendMs: null, firstStopReason: null,
      // Calls the first prompt already announced: their late updates don't count as the input prompt starting.
      droppedTextChars: 0, droppedThinkingChars: 0, refusedCalls: 0, idsBeforeSend: new Set(this.#bridgedCalls.keys()),
    };
    handover.timer = setTimeout(() => this.#onHandoverTimeout(handover), this.#options.handoverTimeoutMs ?? HANDOVER_TIMEOUT_MS);
    handover.timer.unref?.();
    this.#handover = handover;
  }

  /** Keeps the map of bridged ACP tool calls, and the handover's view of tool-call updates. */
  #trackToolCall(update: ToolCallUpdate & { sessionUpdate: string }): void {
    const id = update.toolCallId;
    const handover = this.#handover;
    if (handover && handover.phase !== "sent") {
      this.#options.log.write("handover-tool-update", { toolCallId: id, title: update.title ?? null, status: update.status ?? null });
      handover.idsBeforeSend.add(id);
    } else if (handover && id !== handover.toolCallId && !handover.idsBeforeSend.has(id)) {
      this.#finishHandover();
    }
    let entry = this.#bridgedCalls.get(id);
    const name = this.#profile.bridgeToolName(update);
    if (!entry && name !== null) {
      entry = { name, argsKey: argsKeyOf(update.rawInput), seq: ++this.#bridgedSeq };
      this.#bridgedCalls.set(id, entry);
    } else if (entry && update.rawInput !== undefined) {
      entry.argsKey = argsKeyOf(update.rawInput);
    }
    if (!entry) return;
    if (update.status) entry.status = update.status;
    if (!isTerminalStatus(update.status)) return;
    this.#onHeldCallTerminal(id, update.status!);
    const current = this.#handover;
    if (!(current && current.phase !== "sent" && current.toolCallId === id)) this.#bridgedCalls.delete(id);
  }

  /** Kiro confirmed the held call's result: cancel its step, so the input can follow in the same session. */
  #onHeldCallTerminal(toolCallId: string, status: string): void {
    const handover = this.#handover;
    if (!handover || handover.phase !== "awaiting-terminal" || handover.generation !== this.#generation
      || handover.toolCallId !== toolCallId) return;
    handover.terminalStatus = status;
    handover.terminalMs = Date.now() - handover.answeredAt;
    handover.phase = "cancelling";
    this.#options.log.write("cancel", { handover: true });
    if (this.#session && this.#process) {
      void this.#process.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.#session.sessionId }).catch(() => {});
    }
  }

  #onHandoverTimeout(handover: HandoverRecord): void {
    if (this.#handover !== handover || handover.generation !== this.#generation || handover.phase === "sent") return;
    const current = this.#current;
    if (!current || current.settled) return;
    this.#dropHandover("timeout");
    current.resolve({ kind: "reseed", reason: "handover-timeout" });
  }

  /** The input prompt produced its first output, stopped or made a call: the handover went through. */
  #finishHandover(): void {
    const handover = this.#handover;
    if (!handover || handover.phase !== "sent") return;
    this.#writeHandover(handover, handover.outcome ?? "sent");
    this.#handover = undefined;
  }

  /** Ends a pending handover; with an outcome, writes its event. Every write ends the record, so it writes once. */
  #dropHandover(outcome?: HandoverOutcome): void {
    const handover = this.#handover;
    if (!handover) return;
    clearTimeout(handover.timer);
    if (handover.toolCallId) this.#bridgedCalls.delete(handover.toolCallId);
    if (outcome) this.#writeHandover(handover, outcome);
    this.#handover = undefined;
  }

  #writeHandover(handover: HandoverRecord, outcome: HandoverOutcome): void {
    this.#options.log.write("handover", {
      tool: handover.tool, ompToolCallId: handover.ompToolCallId ?? null, toolCallId: handover.toolCallId, outcome,
      terminalStatus: handover.terminalStatus, terminalMs: handover.terminalMs, sendMs: handover.sendMs,
      firstStopReason: handover.firstStopReason, droppedTextChars: handover.droppedTextChars,
      droppedThinkingChars: handover.droppedThinkingChars, refusedCalls: handover.refusedCalls,
      agentVersion: this.#agentVersion ?? null,
    });
  }

  /**
   * Sets `contextTokens` for the step. With a profile that reads a context percentage (Kiro): the full window after a
   * Kiro compaction, so OMP compacts at once; otherwise the percentage scaled to the window; nothing before the first
   * percentage. Otherwise the last `usage_update`.
   */
  #reportContext(usage: Usage, model: StepModel): void {
    const window = model.contextWindow;
    if (!this.#profile.onSessionInfo) applyContextUsage(usage, undefined, this.#contextUsage);
    else if (typeof window === "number" && window > 0) {
      const { percent, compacted } = this.#contextPercent;
      if (compacted) usage.contextTokens = window;
      else if (percent !== undefined) usage.contextTokens = scaledContextTokens(window, percent);
    }
    const credits = this.#unreportedCredits + this.#credits.total - this.#credits.reported;
    if (credits > 0) {
      usage.credits = { cost: credits };
      this.#credits.reported = this.#credits.total;
      this.#unreportedCredits = 0;
    }
  }

  #emit(kind: "text" | "thinking", text: string): void {
    const handover = this.#handover;
    if (handover && handover.phase !== "sent") {
      // Kiro's output after the held call's result and before the cancel never reaches OMP.
      if (kind === "text") handover.droppedTextChars += text.length;
      else handover.droppedThinkingChars += text.length;
      return;
    }
    this.#finishHandover();
    if (this.#current && !this.#current.settled) this.#current.writer.append(kind, text);
    else this.#buffer.push({ kind, text });
  }

  #flushBuffer(): void {
    const buffered = this.#buffer;
    this.#buffer = [];
    for (const { kind, text } of buffered) this.#current?.writer.append(kind, text);
  }

  #onCall(generation: number, call: HeldCall): void {
    if (generation !== this.#generation) {
      call.fail(CLOSED_ERROR);
      return;
    }
    const handover = this.#handover;
    if (handover && handover.phase !== "sent") {
      // A call Kiro started after the held call's result: OMP never sees it.
      handover.refusedCalls += 1;
      this.#options.log.write("call-superseded", { tool: call.name });
      call.fail(SUPERSEDED_ERROR);
      return;
    }
    this.#finishHandover();
    const remaining = Math.max(0, this.#options.holdLimitMs - (Date.now() - call.receivedAt));
    const timer = setTimeout(() => this.#onHoldExpired(generation, call), remaining);
    timer.unref?.();
    this.#holdTimers.set(call, timer);
    this.#options.log.write("call-received", { tool: call.name, progressToken: call.progressToken });
    if (!this.#held && this.#current && !this.#current.settled) {
      this.#held = { call };
      this.#clearWatchdog();
      this.#current.resolve({ kind: "toolUse", call });
    } else if (this.#held) {
      this.#queue.push(call);
    } else {
      this.#options.log.write("call-without-request", { tool: call.name });
      this.#clearHoldTimer(call);
      call.fail("No OMP request is open for this tool call.");
    }
  }

  #onCallDropped(generation: number, call: HeldCall): void {
    if (generation !== this.#generation) return;
    this.#clearHoldTimer(call);
    this.#options.log.write("held-call-dropped", { tool: call.name });
    if (this.#current && !this.#current.settled) {
      this.#current.resolve({ kind: "error", error: new Error(`${this.#options.agent.name} closed a tool call before its result arrived`) });
      void this.#teardown("held call dropped", "dead");
      return;
    }
    this.#failWhileHeld("held call dropped");
  }

  #onHoldExpired(generation: number, call: HeldCall): void {
    if (generation !== this.#generation || !call.open) return;
    this.#options.log.write("hold-expired", { tool: call.name, heldMs: Date.now() - call.receivedAt });
    if (this.#current && !this.#current.settled) {
      this.#current.resolve({ kind: "error", error: new Error("ACP provider: the tool call passed the hold limit") });
    }
    this.#failWhileHeld("hold expired");
  }

  #onExit(generation: number, exit: { code: number | null; signal: string | null }): void {
    if (generation !== this.#generation) return;
    this.#options.log.write("process-exit", { code: exit.code, signal: exit.signal });
    this.#generation += 1;
    this.state = "dead";
    clear(this.ledger);
    this.#failOpenCalls("The ACP agent exited.");
    this.#resetRun();
    void this.#bridge?.close();
    this.#bridge = undefined;
    this.#session = undefined;
    this.#process = undefined;
    if (this.#current && !this.#current.settled) {
      this.#current.resolve({ kind: "error", error: new AgentRunError(`ACP agent exited (code ${exit.code}, signal ${exit.signal})`, undefined, "") });
    }
  }

  /** A failure with no request open, or a hold expiry: fail calls, stop the process, clear the ledger. */
  #failWhileHeld(reason: string): void {
    clear(this.ledger);
    void this.#teardown(reason, "dead");
    this.#armIdleTimer();
  }

  #failOpenCalls(message: string): void {
    for (const call of [...this.#queue, ...(this.#held ? [this.#held.call] : [])]) {
      this.#clearHoldTimer(call);
      call.fail(message);
    }
    this.#bridge?.failAll(message);
    this.#held = undefined;
    this.#queue = [];
  }

  #resetRun(): void {
    this.#dropHandover("aborted");
    this.#runEnded();
    this.#runUsage = undefined;
    this.#buffer = [];
    this.#contextUsage = {};
  }

  /** Stops the process and bridge of the current generation. */
  async #teardown(reason: string, state: HostState = this.state): Promise<void> {
    this.#generation += 1;
    this.#startup?.abort();
    this.#startup = undefined;
    this.#failOpenCalls(`The ACP session was reset (${reason}).`);
    this.#resetRun();
    const agentProcess = this.#process;
    const bridge = this.#bridge;
    const session = this.#session;
    this.#process = undefined;
    this.#bridge = undefined;
    this.#session = undefined;
    this.#model = undefined;
    if (agentProcess || bridge) this.state = state === "open" ? "dead" : state;
    session?.dispose();
    if (agentProcess && !agentProcess.hasExited) this.#options.log.write("process-stop", { reason });
    await Promise.all([agentProcess?.stop(), bridge?.close()]);
  }

  /** Abort or stall while a request's stream is open. */
  async #abort(error: Error, aborted: boolean): Promise<void> {
    const current = this.#current;
    if (!current || current.settled || this.#aborting) return;
    this.#dropHandover("aborted");
    if (this.#startup) {
      // No prompt is outstanding: stopping the agent is the only way to stop the startup or the model selection.
      // The request ends first, so the error the interrupted startup throws doesn't replace this one. `#aborting`
      // isn't set: it guards a running prompt's outcome, and `step` may return, and the next request start, before
      // this teardown has finished.
      this.#failOpenCalls("The OMP request was aborted.");
      clear(this.ledger);
      current.resolve({ kind: "error", error, aborted });
      this.#options.log.write("startup-aborted", { aborted });
      await this.#teardown("request aborted during startup", "dead");
      return;
    }
    this.#aborting = true;
    try {
      this.#failOpenCalls("The OMP request was aborted.");
      clear(this.ledger);
      if (this.#outstanding > 0 && this.#session && this.#process) {
        const idle = this.#runIdle?.promise ?? Promise.resolve();
        this.#options.log.write("cancel", {});
        void this.#process.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.#session.sessionId }).catch(() => {});
        const stopped = await Promise.race([
          idle.then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), this.#options.cancelWaitMs ?? CANCEL_WAIT_MS).unref?.()),
        ]);
        if (!stopped) await this.#teardown("run did not stop after cancel", "dead");
      }
    } finally {
      this.#aborting = false;
      current.resolve({ kind: "error", error, aborted });
    }
  }

  #armWatchdog(): void {
    this.#clearWatchdog();
    const timeoutMs = this.#options.streamIdleTimeoutMs;
    if (timeoutMs === undefined || !this.#current || this.#current.settled || this.#held) return;
    this.#watchdog = setTimeout(() => {
      this.#options.log.write("stream-stalled", { timeoutMs });
      void this.#abort(new Error(stallError(timeoutMs)), false);
    }, timeoutMs);
    this.#watchdog.unref?.();
  }

  #clearWatchdog(): void {
    if (this.#watchdog) clearTimeout(this.#watchdog);
    this.#watchdog = undefined;
  }

  #clearHoldTimer(call: HeldCall): void {
    const timer = this.#holdTimers.get(call);
    if (timer) clearTimeout(timer);
    this.#holdTimers.delete(call);
  }

  #armIdleTimer(): void {
    this.#clearIdleTimer();
    if (this.#closed || this.busy) return;
    // A host that served one message (a subagent's task, a one-off question) closes sooner.
    const ms = this.turns >= 2 ? this.#options.idleTimeoutMs : (this.#options.firstRequestIdleMs ?? FIRST_REQUEST_IDLE_MS);
    this.#idleTimer = setTimeout(() => {
      this.#options.log.write("idle-close", { idleMs: ms });
      this.close();
    }, ms);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  /** Synchronous, as `ProviderSessionState` requires: starts the cleanup without waiting for it. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearIdleTimer();
    this.#clearWatchdog();
    clear(this.ledger);
    if (this.#current && !this.#current.settled) this.#current.resolve({ kind: "error", error: new Error(CLOSED_ERROR) });
    void this.#teardown("host closed", "closed").then(() => { this.state = "closed"; });
    this.state = "closed";
    this.#options.onClosed?.(this);
  }

  releaseSession(sessionId: string): void {
    if (sessionId === this.sessionId) this.close();
  }
}

// ---- Where hosts are kept ----

const moduleHosts = new Map<string, SessionHost>();
const liveHosts = new Map<string, Set<SessionHost>>();

export type HostForOptions = {
  providerSessionState?: Map<string, ProviderSessionState>;
};

export type HostForResult = { host: SessionHost } | { host: undefined; reason: "host-cap-full" };

/** The number of live hosts for an agent. */
export function liveHostCount(agentId: string): number {
  return liveHosts.get(agentId)?.size ?? 0;
}

/**
 * The host for an OMP session and agent, created if needed. With `providerSessionState`, the host is
 * kept there; otherwise in a module-level map. At most 2 live hosts per agent: a third closes the
 * least recently used idle host, or, when every host is busy, none is returned.
 */
export function hostFor(sessionId: string, agentId: string, options: HostForOptions,
  create: (onClosed: (host: SessionHost) => void) => SessionHost): HostForResult {
  const stateKey = `omp-acp-provider:${agentId}:${sessionId}`;
  const mapKey = `${sessionId}:${agentId}`;
  const store = options.providerSessionState;
  const existing = store ? store.get(stateKey) : moduleHosts.get(mapKey);
  if (existing instanceof SessionHost && !existing.closed) return { host: existing };
  const live = liveHosts.get(agentId) ?? new Set<SessionHost>();
  liveHosts.set(agentId, live);
  if (live.size >= MAX_LIVE_HOSTS_PER_AGENT) {
    const idle = [...live].filter(host => !host.busy).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!idle) return { host: undefined, reason: "host-cap-full" };
    idle.close();
  }
  const host = create(closedHost => {
    live.delete(closedHost);
    if (store) {
      if (store.get(stateKey) === closedHost) store.delete(stateKey);
    } else if (moduleHosts.get(mapKey) === closedHost) moduleHosts.delete(mapKey);
  });
  live.add(host);
  if (store) store.set(stateKey, host);
  else moduleHosts.set(mapKey, host);
  return { host };
}

/** Closes every host. For tests. */
export function closeAllHosts(): void {
  for (const hosts of liveHosts.values()) for (const host of [...hosts]) host.close();
}
