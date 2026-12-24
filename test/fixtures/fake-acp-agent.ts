/**
 * A scripted fake ACP agent, run as `bun test/fixtures/fake-acp-agent.ts <script.json>`.
 *
 * Each `session/prompt` takes the next entry of `prompts` (shared by every process started with the
 * same script, through a counter file next to the record file) and runs its actions. Every message
 * the agent receives, and what it saw of tool results, cancels and permissions, is appended to
 * `record` as JSON lines, each with the time it was written (`at`), so tests can check what the plugin sent and when.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

type ToolCallSpec = { name: string; arguments?: Record<string, unknown>; progressToken?: string };
type Action =
  | { text: string }
  | { thought: string }
  | { usageUpdate: { used: number; size?: number } }
  | { call: ToolCallSpec; echo?: boolean }
  | { calls: ToolCallSpec[]; echo?: boolean }
  | { startCall: ToolCallSpec }
  | { awaitCalls: true; echo?: boolean }
  /** A `tool_call` notice, in Claude Code's form (`_meta.claudeCode.toolName`) or, with `kiro`, in Kiro's. */
  | { toolNotice: { title: string; toolName?: string; kiro?: { serverName?: string; rawInputId?: string } } }
  /** Kiro's `session_info_update` with a context percentage. */
  /** With `tokens`, a breakdown in two categories whose own percentages add up to `percent`, unless `stale`. */
  | { sessionInfo: { percent: number; tokens?: number; stale?: boolean } }
  /** Kiro's running credit total for the session (`session_info_update`, kind `session_usage`). */
  | { sessionCredits: number }
  /** Kiro's `tool_call` update for a bridged call that makes no MCP call: a decoy for matching tests. */
  | { bridgedToolCall: { name: string; arguments?: Record<string, unknown> } }
  /** Starts a tool call, then closes its connection before the result arrives. */
  | { dropCall: ToolCallSpec }
  | { permission: { title: string } }
  | { sleep: number }
  | { wait: true }
  | { exit: number }
  | { error: { message: string; code?: number; data?: unknown } }
  | { end: { stopReason?: string; usage?: Record<string, number> } };
type Script = {
  record: string;
  prompts: { actions: Action[] }[];
  /** Fails every prompt with this error until the given time. */
  failUntil?: { until: number; message: string; data?: unknown };
  refuseConcurrentPrompt?: boolean;
  ignoreCancel?: boolean;
  /** Offers a `mode` select config option with these values, as Kiro does for its agents. */
  modes?: string[];
  /**
   * What a `set_config_option` response reports for the mode (with `modes`). `kiro` (default): as kiro-cli 3.10.2 does,
   * the requested mode if offered, otherwise the mode stays as it was, with no error. `stay`: the mode never changes.
   * `none`: the response carries no config options.
   */
  modeReadback?: "kiro" | "stay" | "none";
  /** As Kiro does: a tool result over 30,000 characters reaches the model as a head-and-tail preview. */
  kiroTruncateResults?: boolean;
  /** As Kiro does: a second `session/prompt` while one runs cancels the running one, then runs. */
  kiroCancelOnSecondPrompt?: boolean;
  /**
   * Never answers one request for `method` (and, if given, `configId`): the first, or the one after `skip` others,
   * counted across every process started with the script. The rest are answered as usual.
   */
  hang?: { method: string; configId?: string; skip?: number };
  /** Answers every request for this method with a JSON-RPC error. */
  failMethod?: string;
  /** Reported in `initialize`'s `agentCapabilities`; left out when unset. */
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  /** Leaves the model select out of `session/new`, as an agent without model choices does. */
  noModelOption?: boolean;
  /**
   * As Kiro does when its list loads late: sends the model select in a `config_option_update` this long after
   * `session/new`. Use with `noModelOption`.
   */
  lateModelOptionMs?: number;
  /**
   * With `noModelOption`: answers a model selection anyway, as Kiro does before its list loads. `taken` reports the
   * model back as the only choice; `ignored` reports no model option.
   */
  earlyModelSelection?: "taken" | "ignored";
  /**
   * Sends Kiro's ACP updates around each tool call, in the order check K10 recorded: an optional "Tool Load"
   * `tool_call` and its `completed` update, then the bridged `tool_call` (`pending`, then `in_progress`), a 20 ms pause,
   * the MCP call, and after its result the terminal `tool_call_update`, scheduled `terminalDelayMs` (default 0) later.
   * `callTool` returns at once, so the next action runs during the delay, and the update is sent when the timer fires
   * whether or not the prompt was cancelled. That is the fake's assumption: K10 always sent the cancel after the
   * terminal update, so it never showed what Kiro does when the cancel comes first. `terminalStatus` defaults to
   * `completed`, or `failed` when the result is an error, which is also an assumption: no K10 run had a call in the
   * window. `strayTerminalAfterResult` sends, right after the result, a call with no MCP side that ends at once: a
   * "Tool Load" one, or a bridged one for the same tool with other arguments.
   */
  kiroToolUpdates?: {
    toolLoad?: boolean; terminalDelayMs?: number; omitTerminal?: boolean; terminalStatus?: "completed" | "failed";
    strayTerminalAfterResult?: "toolLoad" | "sameName";
  };
  /** The first `session/prompt` after a `session/cancel` fails with this error; once per process, using no entry. */
  refusePromptAfterCancel?: { message: string };
};

const MODEL_OPTION = { id: "model", name: "Model", category: "model", type: "select", currentValue: "opus",
  options: [{ name: "Opus", value: "opus" }, { name: "Sonnet", value: "sonnet" }] };

const script = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Script;
const counterPath = `${script.record}.counter`;
const record = (entry: Record<string, unknown>) => appendFileSync(script.record, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...entry })}\n`);
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
let nextId = 1;
const pendingClientRequests = new Map<number, (result: unknown) => void>();
let sessionCounter = 0;
let mcp: { url: string; headers: Record<string, string> } | undefined;
let mcpInitialized = false;
let currentMode: string | undefined;
let currentModel: string | undefined;
let cancelSeen = false;
let refusedAfterCancel = false;

function takePromptIndex(): number {
  const index = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) : 0;
  writeFileSync(counterPath, String(index + 1));
  return index;
}

/** Whether this request is the one `hang` names, counting matches in a file next to the record file. */
function takeHang(method: string | undefined, params: Record<string, unknown>): boolean {
  const hang = script.hang;
  if (!hang || method !== hang.method || (hang.configId !== undefined && params.configId !== hang.configId)) return false;
  const countPath = `${script.record}.hang`;
  const seen = existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) : 0;
  writeFileSync(countPath, String(seen + 1));
  return seen === (hang.skip ?? 0);
}

function update(sessionId: string, value: Record<string, unknown>) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
}

function requestClient(method: string, params: unknown): Promise<unknown> {
  const id = nextId++;
  send({ jsonrpc: "2.0", id: `agent-${id}`, method, params });
  return new Promise(resolve => pendingClientRequests.set(id, resolve));
}

async function mcpPost(body: unknown, signal?: AbortSignal): Promise<{ messages: Record<string, unknown>[] }> {
  const response = await fetch(mcp!.url, {
    method: "POST",
    headers: { ...mcp!.headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (response.status === 202) return { messages: [] };
  const text = await response.text();
  if (!(response.headers.get("content-type") ?? "").includes("event-stream")) return { messages: text ? [JSON.parse(text)] : [] };
  const messages: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) if (line.startsWith("data: ")) messages.push(JSON.parse(line.slice(6)));
  return { messages };
}

const BRIDGE_PREFIX = "@omp-native-tools/";

/** Kiro's updates for a call with no MCP side that ends at once. */
function sendEndedCall(sessionId: string, kind: "toolLoad" | "sameName", name: string): void {
  const toolCallId = `${kind === "toolLoad" ? "load" : "stray"}-${nextId++}`;
  update(sessionId, kind === "toolLoad"
    ? { sessionUpdate: "tool_call", toolCallId, title: "Tool Load", status: "in_progress", rawInput: { id: `tool::omp-native-tools::${name}` } }
    : { sessionUpdate: "tool_call", toolCallId, title: `${BRIDGE_PREFIX}${name}`, status: "pending", rawInput: { stray: true },
      _meta: { kiro: { serverName: "omp-native-tools" } } });
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
}

async function callTool(spec: ToolCallSpec, signal: AbortSignal, sessionId: string): Promise<string> {
  if (!mcp) throw new Error("no MCP server");
  const kiro = script.kiroToolUpdates;
  let toolCallId: string | undefined;
  if (kiro) {
    if (kiro.toolLoad) sendEndedCall(sessionId, "toolLoad", spec.name);
    toolCallId = `tc-${nextId++}`;
    update(sessionId, {
      sessionUpdate: "tool_call", toolCallId, title: `${BRIDGE_PREFIX}${spec.name}`, status: "pending", rawInput: spec.arguments ?? {},
      _meta: { kiro: { serverName: "omp-native-tools" } },
    });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
    await Bun.sleep(20);
  }
  if (!mcpInitialized) {
    await mcpPost({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
    mcpInitialized = true;
  }
  const id = `call-${nextId++}`;
  const { messages } = await mcpPost({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name: spec.name, arguments: spec.arguments ?? {}, ...(spec.progressToken ? { _meta: { progressToken: spec.progressToken } } : {}) },
  }, signal);
  const progress = messages.filter(message => message.method === "notifications/progress").length;
  const final = messages.find(message => message.id === id) as { result?: { content?: { type: string; text?: string }[]; isError?: boolean } } | undefined;
  const full = (final?.result?.content ?? []).map(part => part.text ?? `[${part.type}]`).join("");
  const text = script.kiroTruncateResults && full.length > 30_000 ? `${full.slice(0, 100)}\n[truncated]\n${full.slice(-100)}` : full;
  const isError = final?.result?.isError === true;
  record({ event: "toolResult", name: spec.name, text, isError, progress, ...(toolCallId ? { toolCallId } : {}) });
  if (kiro && toolCallId) {
    if (kiro.strayTerminalAfterResult) sendEndedCall(sessionId, kiro.strayTerminalAfterResult, spec.name);
    if (!kiro.omitTerminal) {
      const status = kiro.terminalStatus ?? (isError ? "failed" : "completed");
      const id = toolCallId;
      setTimeout(() => {
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status });
        record({ event: "terminalUpdate", toolCallId: id, status });
      }, kiro.terminalDelayMs ?? 0);
    }
  }
  return text;
}

type ActivePrompt = { id: unknown; sessionId: string; controller: AbortController; handedOver: boolean; cancelled: boolean };
let active: ActivePrompt | undefined;
const queuedPrompts: { id: unknown; sessionId: string }[] = [];

async function runPrompt(id: unknown, sessionId: string): Promise<void> {
  const prompt: ActivePrompt = { id, sessionId, controller: new AbortController(), handedOver: false, cancelled: false };
  active = prompt;
  const respond = (result: unknown) => send({ jsonrpc: "2.0", id, result });
  const fail = (error: { message: string; code?: number; data?: unknown }) =>
    send({ jsonrpc: "2.0", id, error: { code: error.code ?? -32603, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
  try {
    if (script.failUntil && Date.now() < script.failUntil.until) {
      fail({ message: script.failUntil.message, data: script.failUntil.data });
      return;
    }
    const entry = script.prompts[takePromptIndex()] ?? { actions: [{ text: "no script entry" }] };
    let end: { stopReason?: string; usage?: Record<string, number> } = {};
    const started: Promise<string>[] = [];
    for (const action of entry.actions) {
      if (prompt.cancelled) break;
      if ("text" in action) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: action.text } });
      else if ("thought" in action) update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: action.thought } });
      else if ("usageUpdate" in action) update(sessionId, { sessionUpdate: "usage_update", used: action.usageUpdate.used, size: action.usageUpdate.size ?? 200000 });
      else if ("sessionInfo" in action) {
        const { percent, tokens, stale } = action.sessionInfo;
        const share = (part: number) => tokens ? Math.round((stale ? percent / 4 : percent) * part / tokens * 10) / 10 : 0;
        update(sessionId, { sessionUpdate: "session_info_update", _meta: { kiro: {
          kind: "context_usage", contextUsage: { usagePercentage: percent }, usagePercentage: percent, summarizationThreshold: 80,
          ...(tokens === undefined ? {} : { breakdown: {
            tools: { tokens: Math.floor(tokens / 4), percent: share(Math.floor(tokens / 4)) },
            yourPrompts: { tokens: tokens - Math.floor(tokens / 4), percent: share(tokens - Math.floor(tokens / 4)) },
          } }),
        } } });
      } else if ("toolNotice" in action && action.toolNotice.kiro) {
        const { serverName, rawInputId } = action.toolNotice.kiro;
        update(sessionId, {
          sessionUpdate: "tool_call", toolCallId: `notice-${nextId++}`, title: action.toolNotice.title, status: "pending",
          ...(rawInputId ? { rawInput: { id: rawInputId } } : {}),
          ...(serverName ? { _meta: { kiro: { serverName } } } : {}),
        });
      } else if ("sessionCredits" in action) {
        update(sessionId, { sessionUpdate: "session_info_update", _meta: { kiro: {
          kind: "session_usage", credits: [{ usage: action.sessionCredits, unit: "credit", unitPlural: "credits" }],
        } } });
      } else if ("bridgedToolCall" in action) {
        update(sessionId, {
          sessionUpdate: "tool_call", toolCallId: `decoy-${nextId++}`, title: `${BRIDGE_PREFIX}${action.bridgedToolCall.name}`,
          status: "pending", rawInput: action.bridgedToolCall.arguments ?? {}, _meta: { kiro: { serverName: "omp-native-tools" } },
        });
      } else if ("dropCall" in action) {
        const controller = new AbortController();
        callTool(action.dropCall, controller.signal, sessionId).catch(() => record({ event: "callDropped", name: action.dropCall.name }));
        await Bun.sleep(150);
        controller.abort();
      } else if ("toolNotice" in action) {
        update(sessionId, {
          sessionUpdate: "tool_call", toolCallId: `notice-${nextId++}`, title: action.toolNotice.title, status: "pending",
          _meta: { claudeCode: { toolName: action.toolNotice.toolName ?? action.toolNotice.title } },
        });
      } else if ("permission" in action) {
        const result = await requestClient("session/request_permission", {
          sessionId, toolCall: { toolCallId: `perm-${nextId}`, title: action.permission.title, status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
        });
        record({ event: "permission", title: action.permission.title, result });
      } else if ("call" in action || "calls" in action) {
        const specs = "call" in action ? [action.call] : action.calls;
        try {
          const texts = await Promise.all(specs.map(spec => callTool(spec, prompt.controller.signal, sessionId)));
          if (action.echo) for (const text of texts) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `result: ${text}` } });
        } catch (error) {
          record({ event: "toolCallFailed", message: String(error) });
        }
      } else if ("startCall" in action) {
        const pending = callTool(action.startCall, prompt.controller.signal, sessionId);
        pending.catch(error => record({ event: "toolCallFailed", message: String(error) }));
        started.push(pending);
      } else if ("awaitCalls" in action) {
        const texts = await Promise.all(started.splice(0).map(pending => pending.catch(() => "")));
        if (action.echo) for (const text of texts) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `result: ${text}` } });
      } else if ("sleep" in action) await Bun.sleep(action.sleep);
      else if ("wait" in action) {
        await new Promise<void>(resolve => prompt.controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      } else if ("exit" in action) {
        record({ event: "exit", code: action.exit });
        process.exit(action.exit);
      } else if ("error" in action) {
        fail(action.error);
        return;
      } else if ("end" in action) end = action.end;
      if (prompt.handedOver) {
        respond({ stopReason: "end_turn", ...(end.usage ? { usage: end.usage } : {}) });
        return;
      }
    }
    if (prompt.cancelled) respond({ stopReason: "cancelled" });
    else respond({ stopReason: end.stopReason ?? "end_turn", ...(end.usage ? { usage: end.usage } : {}) });
  } finally {
    if (active === prompt) active = undefined;
    const next = queuedPrompts.shift();
    if (next) void runPrompt(next.id, next.sessionId);
  }
}

createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown };
  record({ dir: "in", message });
  if (message.method === undefined && typeof message.id === "string" && message.id.startsWith("agent-")) {
    pendingClientRequests.get(Number(message.id.slice(6)))?.(message.result);
    return;
  }
  const params = message.params ?? {};
  if (takeHang(message.method, params)) return;
  if (message.method !== undefined && message.method === script.failMethod) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: `fake agent: ${message.method} failed` } });
    return;
  }
  switch (message.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {
        mcpCapabilities: { http: true }, ...(script.promptCapabilities ? { promptCapabilities: script.promptCapabilities } : {}),
      } } });
      return;
    case "session/new": {
      const meta = params._meta as { claudeCode?: { options?: { mcpServers?: Record<string, { url: string; headers: Record<string, string> }> } } } | undefined;
      const fromMeta = meta?.claudeCode?.options?.mcpServers?.["omp-native-tools"];
      const fromAcp = (params.mcpServers as { name: string; type?: string; url?: string; headers?: { name: string; value: string }[] }[] | undefined)
        ?.find(server => server.name === "omp-native-tools" && server.type === "http");
      mcp = fromMeta ?? (fromAcp ? { url: fromAcp.url!, headers: Object.fromEntries((fromAcp.headers ?? []).map(h => [h.name, h.value])) } : undefined);
      mcpInitialized = false;
      currentMode = script.modes?.[0];
      currentModel = undefined;
      sessionCounter += 1;
      const sessionId = `fake-session-${sessionCounter}`;
      send({ jsonrpc: "2.0", id: message.id, result: {
        sessionId,
        configOptions: [
          ...(script.modes ? [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: script.modes[0],
            options: script.modes.map(value => ({ name: value, value })) }] : []),
          ...(script.noModelOption ? [] : [MODEL_OPTION]),
        ],
      } });
      if (script.lateModelOptionMs !== undefined) {
        update(sessionId, { sessionUpdate: "config_option_update", configOptions: [] });
        setTimeout(() => {
          update(sessionId, { sessionUpdate: "config_option_update",
            configOptions: [{ ...MODEL_OPTION, currentValue: currentModel ?? MODEL_OPTION.currentValue }] });
          record({ event: "lateModelList" });
        }, script.lateModelOptionMs);
      }
      return;
    }
    case "session/set_config_option": {
      const params = message.params as { configId?: string; value?: string };
      if (params.configId === "model" && script.earlyModelSelection) {
        const { value } = params;
        const taken = script.earlyModelSelection === "taken";
        if (taken) currentModel = value;
        send({ jsonrpc: "2.0", id: message.id, result: {
          configOptions: taken ? [{ ...MODEL_OPTION, currentValue: value, options: [{ name: value, value }] }] : [],
        } });
        return;
      }
      const readback = script.modeReadback ?? "kiro";
      if (!script.modes || params.configId !== "mode" || readback === "none") {
        send({ jsonrpc: "2.0", id: message.id, result: { configOptions: [] } });
        return;
      }
      if (readback === "kiro" && params.value !== undefined && script.modes.includes(params.value)) currentMode = params.value;
      send({ jsonrpc: "2.0", id: message.id, result: { configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select",
        currentValue: currentMode, options: script.modes.map(value => ({ name: value, value })) }] } });
      return;
    }
    case "session/prompt": {
      const sessionId = String(params.sessionId);
      if (script.refusePromptAfterCancel && cancelSeen && !refusedAfterCancel) {
        refusedAfterCancel = true;
        record({ event: "promptRefused" });
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: script.refusePromptAfterCancel.message } });
        return;
      }
      if (active) {
        if (script.kiroCancelOnSecondPrompt) {
          record({ event: "cancelledBySecondPrompt" });
          active.cancelled = true;
          active.controller.abort();
          queuedPrompts.push({ id: message.id, sessionId });
          return;
        }
        if (script.refuseConcurrentPrompt) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error: a prompt is already running" } });
          return;
        }
        active.handedOver = true;
        queuedPrompts.push({ id: message.id, sessionId });
        return;
      }
      void runPrompt(message.id, sessionId);
      return;
    }
    case "session/cancel":
      cancelSeen = true;
      record({ event: "cancel" });
      if (active && !script.ignoreCancel) {
        active.cancelled = true;
        active.controller.abort();
      }
      return;
    default:
      if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
