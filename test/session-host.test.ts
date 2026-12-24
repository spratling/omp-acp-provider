import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message, Tool, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { killLiveAgentGroups, liveAgentGroups } from "../src/agent-process";
import { profileFor } from "../src/agent-profile";
import { createAssistantWriter } from "../src/assistant-writer";
import type { AgentConfig } from "../src/config";
import {
  CLOSED_ERROR, OVERLAP_ERROR, SessionHost, closeAllHosts, hostFor, stallError, type SessionHostOptions,
} from "../src/session-host";
import { openSessionLog } from "../src/session-log";

const FAKE_AGENT = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
const tools = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } },
] as unknown as Tool[];
const model = { id: "claude/opus", api: "omp-acp-agent", provider: "acp-claude", contextWindow: 200_000,
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
const dirs: string[] = [];
const hosts: SessionHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) host.close();
  closeAllHosts();
  await Bun.sleep(50);
  killLiveAgentGroups();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ScriptOptions = {
  prompts: { actions: unknown[] }[]; refuseConcurrentPrompt?: boolean; ignoreCancel?: boolean; failUntil?: unknown;
  hang?: { method: string; configId?: string; skip?: number }; failMethod?: string;
  promptCapabilities?: { image?: boolean }; noModelOption?: boolean;
};

function setup(script: ScriptOptions, hostOptions: Partial<SessionHostOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-acp-host-"));
  dirs.push(dir);
  const recordPath = join(dir, "record.jsonl");
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify({ record: recordPath, ...script }));
  const agent: AgentConfig = {
    id: "claude", name: "Claude", command: process.execPath, args: [FAKE_AGENT, scriptPath], env: {},
    contextWindow: 200_000, maxTokens: 32_000, modelOverrides: {},
    capabilities: { limitRecognition: true, persistentSession: true, tokenUsage: true },
    persistentSession: true, holdLimitMs: 60_000, idleTimeoutMs: 60_000,
  };
  const log = openSessionLog(dir, "omp-session", "claude");
  const makeHost = (overrides: Partial<SessionHostOptions> = {}) => {
    const host = new SessionHost({ agent, sessionId: "omp-session", cwd: dir, log, holdLimitMs: 60_000, idleTimeoutMs: 60_000, ...hostOptions, ...overrides });
    hosts.push(host);
    return host;
  };
  const records = () => existsSync(recordPath)
    ? readFileSync(recordPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, any>)
    : [];
  const received = (method: string) => records().filter(entry => entry.dir === "in" && entry.message.method === method).map(entry => entry.message);
  const logEvents = () => existsSync(log.path)
    ? readFileSync(log.path, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, any>)
    : [];
  const plans = () => logEvents().filter(entry => entry.event === "plan").map(entry => entry.kind === "resume" ? "resume" : entry.reason);
  return { dir, agent, log, makeHost, records, received, logEvents, plans };
}

const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: Date.now() }) as UserMessage;
const toolResult = (call: { id: string; name: string }, text: string, isError = false): ToolResultMessage => ({
  role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError, timestamp: Date.now(),
}) as ToolResultMessage;

async function request(host: SessionHost, messages: Message[], options: { signal?: AbortSignal; systemPrompt?: string; tools?: Tool[]; modelId?: string } = {}) {
  const stream = createAssistantMessageEventStream();
  const stepModel = { ...model, id: options.modelId ?? model.id };
  const writer = createAssistantWriter(stepModel as Parameters<typeof createAssistantWriter>[0], stream);
  const result = await host.step(stepModel, {
    systemPrompt: options.systemPrompt ?? "system rules", messages, tools: options.tools ?? tools,
  }, { ...(options.signal ? { signal: options.signal } : {}) }, writer);
  if (result.kind === "failed") {
    writer.message.errorMessage = result.error instanceof Error ? result.error.message : String(result.error);
    writer.fail(result.aborted);
  }
  writer.end();
  const message = await stream.result();
  return { message, result, text: message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("") };
}

function toolCallOf(message: AssistantMessage): { id: string; name: string; arguments: Record<string, unknown> } {
  const call = message.content.find(part => part.type === "toolCall");
  if (!call || call.type !== "toolCall") throw new Error(`no tool call in ${JSON.stringify(message.content)}`);
  return call;
}

type Env = ReturnType<typeof setup>;

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** Waits until the fake agent has received `method` `count` times; returns the pid of the process that got the last. */
async function receivedBy(env: Env, method: string, count = 1): Promise<number> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const found = env.records().filter(entry => entry.dir === "in" && entry.message.method === method);
    if (found.length >= count) return found[count - 1]!.pid as number;
    await Bun.sleep(10);
  }
  throw new Error(`the fake agent never received ${method}`);
}

/** The process is gone and no agent group is tracked, allowing a moment for the exit to arrive. */
async function expectGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && (alive(pid) || liveAgentGroups().size > 0); attempt++) await Bun.sleep(20);
  expect(alive(pid)).toBe(false);
  expect(liveAgentGroups().size).toBe(0);
}

/** The bridge URL the fake agent was given in `session/new`, in Claude's `_meta` or Kiro's `mcpServers`. */
function bridgeUrl(env: Env): string {
  const params = env.received("session/new")[0]!.params;
  return params._meta?.claudeCode?.options?.mcpServers?.["omp-native-tools"]?.url ?? params.mcpServers[0].url;
}

/** Right after a failed start: no process, no tracked group, and the bridge no longer accepts connections. */
async function expectTornDownNow(env: Env, host: SessionHost): Promise<void> {
  expect(host.pid).toBeUndefined();
  expect(alive(await receivedBy(env, "initialize"))).toBe(false);
  expect(liveAgentGroups().size).toBe(0);
  const reached = await fetch(bridgeUrl(env), { method: "POST" }).then(() => true, () => false);
  expect(reached).toBe(false);
}

function promptText(prompt: { params: { prompt: { type: string; text?: string }[] } }): string {
  return prompt.params.prompt.map(block => block.text ?? `[${block.type}]`).join("\n");
}

describe("SessionHost", () => {
  test("two user turns resume in one ACP session, the second prompt carrying only the new message", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "first answer" }] }, { actions: [{ text: "second answer" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("hello")]);
    expect(first.text).toBe("first answer");
    const second = await request(host, [user("hello"), first.message, user("again")]);
    expect(second.text).toBe("second answer");
    const prompts = env.received("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(promptText(prompts[1])).toBe("again");
    expect(env.received("session/new")).toHaveLength(1);
    expect(env.plans()).toEqual(["no-session", "resume"]);
  });

  test("a held call is answered on the next request and the same run continues", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "reading. " }, { call: { name: "read", arguments: { path: "a.txt" } }, echo: true }, { text: " done" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("read a")]);
    expect(first.message.stopReason).toBe("toolUse");
    const call = toolCallOf(first.message);
    expect(call).toMatchObject({ name: "read", arguments: { path: "a.txt" } });
    expect(host.callHeld).toBe(true);
    const second = await request(host, [user("read a"), first.message, toolResult(call, "contents of a")]);
    expect(second.message.stopReason).toBe("stop");
    expect(second.text).toBe("result: contents of a done");
    expect(env.received("session/prompt")).toHaveLength(1);
    expect(env.records().find(entry => entry.event === "toolResult")).toMatchObject({ name: "read", text: "contents of a", isError: false });
  });

  test("two calls in one reply reach OMP as two requests with no new prompt", async () => {
    const env = setup({ prompts: [{ actions: [{ calls: [
      { name: "read", arguments: { path: "1" } }, { name: "read", arguments: { path: "2" } },
    ], echo: true }] }] });
    const host = env.makeHost();
    const history: Message[] = [user("read both")];
    const first = await request(host, history);
    const firstCall = toolCallOf(first.message);
    await Bun.sleep(200); // let the sibling call reach the bridge, so it is queued
    history.push(first.message, toolResult(firstCall, `body ${firstCall.arguments.path}`));
    const second = await request(host, history);
    const secondCall = toolCallOf(second.message);
    expect(new Set([firstCall.arguments.path, secondCall.arguments.path])).toEqual(new Set(["1", "2"]));
    history.push(second.message, toolResult(secondCall, `body ${secondCall.arguments.path}`));
    const third = await request(host, history);
    expect(third.text).toContain("result: body 1");
    expect(third.text).toContain("result: body 2");
    expect(env.received("session/prompt")).toHaveLength(1);
    expect(env.logEvents().some(entry => entry.event === "next-queued-call")).toBe(true);
  });

  test("a hold expiry stops the process and the next request reseeds with the tool result replayed", async () => {
    const env = setup({ prompts: [
      { actions: [{ call: { name: "bash", arguments: { command: "make" } } }] },
      { actions: [{ text: "continued after replay" }] },
    ] }, { holdLimitMs: 150 });
    const host = env.makeHost();
    const first = await request(host, [user("build")]);
    const call = toolCallOf(first.message);
    const pid = host.pid;
    await Bun.sleep(400);
    expect(host.state).toBe("dead");
    expect(pid === undefined || !liveAgentGroups().has(pid)).toBe(true);
    const second = await request(host, [user("build"), first.message, toolResult(call, "build finished")]);
    expect(second.text).toBe("continued after replay");
    expect(env.plans()).toEqual(["no-session", "process-died"]);
    const replay = promptText(env.received("session/prompt")[1]);
    expect(replay).toContain("build finished");
    expect(replay).toContain("Continue from the last tool result.");
    expect(env.logEvents().some(entry => entry.event === "hold-expired")).toBe(true);
  });

  test("an abort while the stream is open fails held calls and sends session/cancel", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "working" }, { wait: true }] }] });
    const host = env.makeHost();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const aborted = await request(host, [user("go")], { signal: controller.signal });
    expect(aborted.result).toMatchObject({ kind: "failed", aborted: true });
    expect(aborted.message.stopReason).toBe("aborted");
    expect(env.records().some(entry => entry.event === "cancel")).toBe(true);
    expect(host.ledger.ledger).toBeUndefined();
  });

  test("an aborted tool result is delivered to the held call and the run continues", async () => {
    const env = setup({ prompts: [{ actions: [{ call: { name: "bash", arguments: { command: "sleep" } }, echo: true }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("run")]);
    const call = toolCallOf(first.message);
    const second = await request(host, [user("run"), first.message, toolResult(call, "Tool execution was aborted", true)]);
    expect(second.text).toBe("result: Tool execution was aborted");
    expect(env.records().find(entry => entry.event === "toolResult")).toMatchObject({ isError: true });
    expect(env.plans()).toEqual(["no-session", "resume"]);
  });

  test("a limit error fails the request and the retry reseeds with run-failed", async () => {
    const env = setup({ prompts: [
      { actions: [{ error: { message: "Internal error: You've hit your session limit · resets 11pm (UTC)" } }] },
      { actions: [{ text: "after the limit" }] },
    ] });
    const host = env.makeHost();
    const failed = await request(host, [user("go")]);
    expect(failed.result.kind).toBe("failed");
    expect(failed.message.errorMessage).toContain("You've hit your session limit");
    const retry = await request(host, [user("go")]);
    expect(retry.text).toBe("after the limit");
    expect(env.plans()).toEqual(["no-session", "run-failed"]);
  });

  test("a changed system prompt reseeds with system-changed, a changed tool list with tools-changed", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "one" }] }, { actions: [{ text: "two" }] }, { actions: [{ text: "three" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const second = await request(host, [user("a"), first.message, user("b")], { systemPrompt: "new rules" });
    await request(host, [user("a"), first.message, user("b"), second.message, user("c")], { systemPrompt: "new rules", tools: tools.slice(0, 1) });
    expect(env.plans()).toEqual(["no-session", "system-changed", "tools-changed"]);
    expect(env.received("session/new")).toHaveLength(3);
  });

  test("images reach an agent that reports image prompts, on new input and on a reseed", async () => {
    const env = setup({ promptCapabilities: { image: true }, prompts: [{ actions: [{ text: "one" }] }, { actions: [{ text: "two" }] }] });
    const host = env.makeHost();
    const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
    const withImage = { role: "user", content: [{ type: "text", text: "look" }, image], timestamp: Date.now() } as UserMessage;
    const first = await request(host, [withImage]);
    await request(host, [withImage, first.message, user("again")], { systemPrompt: "new rules" });
    expect(env.plans()).toEqual(["no-session", "system-changed"]);
    const sent = env.received("session/prompt").map(message => message.params.prompt as Record<string, unknown>[]);
    expect(sent[0]).toEqual([{ type: "text", text: "look" }, image]);
    expect(sent[1]?.filter(block => block.type === "image")).toEqual([image]);
    expect(env.logEvents().filter(entry => entry.event === "images").map(entry => [entry.count, entry.path, entry.model, entry.forwarded]))
      .toEqual([[1, "persistent", "claude/opus", true], [1, "persistent", "claude/opus", true]]);
  });

  test("an agent that doesn't report image prompts gets the placeholder instead", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "one" }] }] });
    const host = env.makeHost();
    const withImage = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      timestamp: Date.now() } as UserMessage;
    await request(host, [withImage]);
    expect(env.received("session/prompt")[0]?.params.prompt)
      .toEqual([{ type: "text", text: "look" }, { type: "text", text: "[image attachment not forwarded to ACP]" }]);
    expect(env.logEvents().find(entry => entry.event === "images")).toEqual(expect.objectContaining({ path: "persistent", forwarded: false }));
  });

  test("a process that exits reseeds with process-died", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "hi" }] }, { actions: [{ text: "again" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    process.kill(host.pid!, "SIGKILL");
    await Bun.sleep(150);
    expect(host.state).toBe("dead");
    const second = await request(host, [user("a"), first.message, user("b")]);
    expect(second.text).toBe("again");
    expect(env.plans()).toEqual(["no-session", "process-died"]);
  });

  test("a second concurrent step is refused with no ACP traffic", async () => {
    const env = setup({ prompts: [{ actions: [{ sleep: 300 }, { text: "slow" }] }] });
    const host = env.makeHost();
    const slow = request(host, [user("a")]);
    await Bun.sleep(100);
    const promptsBefore = env.received("session/prompt").length;
    const overlap = await request(host, [user("a")]);
    expect(overlap.message.errorMessage).toBe(OVERLAP_ERROR);
    expect(env.received("session/prompt")).toHaveLength(promptsBefore);
    expect((await slow).text).toBe("slow");
  });

  test("a model change while a call is held reseeds with model-changed", async () => {
    const env = setup({ prompts: [{ actions: [{ call: { name: "read", arguments: {} } }] }, { actions: [{ text: "on sonnet" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const call = toolCallOf(first.message);
    const second = await request(host, [user("a"), first.message, toolResult(call, "x")], { modelId: "claude/sonnet" });
    expect(second.text).toBe("on sonnet");
    expect(env.plans()).toEqual(["no-session", "model-changed"]);
    expect(env.received("session/set_config_option").map(message => message.params.value)).toEqual(["opus", "sonnet"]);
  });

  test("permission requests are approved only for the bridge's tools", async () => {
    const env = setup({ prompts: [{ actions: [
      { permission: { title: "mcp__omp-native-tools__read" } }, { permission: { title: "Bash" } }, { text: "ok" },
    ] }] });
    const host = env.makeHost();
    await request(host, [user("a")]);
    const permissions = env.records().filter(entry => entry.event === "permission");
    expect(permissions.map(entry => entry.result.outcome.optionId)).toEqual(["allow", "reject"]);
    expect(env.logEvents().some(entry => entry.event === "permission-denied" && entry.title === "Bash")).toBe(true);
  });

  test("a tool result plus input goes into the same run, and usage covers the whole run", async () => {
    const env = setup({ prompts: [
      // The usage comes first: a prompt that is taken over answers with the usage set so far.
      { actions: [{ end: { usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 } } }, { call: { name: "read", arguments: {} } }] },
      { actions: [{ text: "saw the input" }, { end: { usage: { inputTokens: 50, outputTokens: 5, cachedReadTokens: 1000, cachedWriteTokens: 0 } } }] },
    ] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    expect(first.message.usage.totalTokens).toBe(0);
    const call = toolCallOf(first.message);
    const second = await request(host, [user("a"), first.message, toolResult(call, "x"), user("also this")]);
    expect(second.text).toBe("saw the input");
    expect(second.message.usage).toMatchObject({ input: 150, output: 15, cacheRead: 1000, totalTokens: 1165 });
    expect(env.received("session/prompt")).toHaveLength(2);
    expect(env.plans()).toEqual(["no-session", "resume"]);
  });

  test("with the agent refusing input during a held call, the request reseeds with handover-refused", async () => {
    const env = setup({ refuseConcurrentPrompt: true, prompts: [
      { actions: [{ call: { name: "read", arguments: {} } }, { sleep: 200 }] },
      { actions: [{ text: "reseeded" }] },
    ] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const call = toolCallOf(first.message);
    const second = await request(host, [user("a"), first.message, toolResult(call, "x"), user("also this")]);
    expect(second.text).toBe("reseeded");
    expect(env.plans()).toEqual(["no-session", "resume", "handover-refused"]);
  });

  test("built-in tool notices are logged and not added to the text; bridge notices are ignored", async () => {
    const env = setup({ prompts: [{ actions: [
      { toolNotice: { title: "Bash", toolName: "Bash" } },
      { toolNotice: { title: "read", toolName: "mcp__omp-native-tools__read" } },
      { text: "clean" },
    ] }] });
    const host = env.makeHost();
    expect((await request(host, [user("a")])).text).toBe("clean");
    expect(env.logEvents().filter(entry => entry.event === "builtin-tool-seen").map(entry => entry.toolName)).toEqual(["Bash"]);
  });

  test("text that arrives while no request is open starts the next request's stream", async () => {
    const env = setup({ prompts: [{ actions: [
      { startCall: { name: "read", arguments: {} } }, { sleep: 100 }, { text: "between requests. " }, { awaitCalls: true }, { text: "after" },
    ] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const call = toolCallOf(first.message);
    await Bun.sleep(200);
    const second = await request(host, [user("a"), first.message, toolResult(call, "x")]);
    expect(second.text).toBe("between requests. after");
  });

  test("the reseed passes the hold timeout, output limit and settings to Claude Code", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "x" }] }] }, { holdLimitMs: 120_000 });
    await request(env.makeHost(), [user("a")]);
    const [sessionNew] = env.received("session/new");
    expect(sessionNew.params.mcpServers).toEqual([]);
    expect(sessionNew.params._meta.systemPrompt).toContain("system rules");
    expect(sessionNew.params._meta.claudeCode.options).toMatchObject({
      tools: [], settingSources: [], strictMcpConfig: true,
      env: { MCP_TOOL_TIMEOUT: "180000", MAX_MCP_OUTPUT_TOKENS: "200000", DISABLE_COMPACT: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" },
      settings: { autoContinueAtUsageLimit: false, disableClaudeAiConnectors: true, autoMemoryEnabled: false },
      mcpServers: { "omp-native-tools": { type: "http" } },
    });
  });

  test("a stalled stream ends with the stall error and session/cancel; a held call stops the watchdog", async () => {
    const env = setup({ prompts: [
      { actions: [{ wait: true }] },
      { actions: [{ call: { name: "read", arguments: {} } }] },
    ] }, { streamIdleTimeoutMs: 1000 }); // The watchdog also times the agent's start.
    const host = env.makeHost();
    const stalled = await request(host, [user("a")]);
    expect(stalled.message.errorMessage).toBe(stallError(1000));
    expect(stalled.result).toMatchObject({ kind: "failed", aborted: false });
    expect(env.records().some(entry => entry.event === "cancel")).toBe(true);
    expect(env.logEvents().some(entry => entry.event === "stream-stalled")).toBe(true);
    const held = await request(host, [user("b")]);
    expect(held.message.stopReason).toBe("toolUse");
    await Bun.sleep(1200);
    expect(host.callHeld).toBe(true);
    expect(env.logEvents().filter(entry => entry.event === "stream-stalled")).toHaveLength(1);
  });

  test("the idle timer closes a host after its first request sooner, and never while a call is held", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "one" }] }, { actions: [{ call: { name: "read", arguments: {} } }] }] },
      { firstRequestIdleMs: 150, idleTimeoutMs: 150 });
    const idle = env.makeHost();
    await request(idle, [user("a")]);
    await Bun.sleep(300);
    expect(idle.closed).toBe(true);
    expect(env.logEvents().some(entry => entry.event === "idle-close")).toBe(true);
    const holding = env.makeHost();
    await request(holding, [user("b")]);
    await Bun.sleep(300);
    expect(holding.closed).toBe(false);
    expect(holding.callHeld).toBe(true);
    expect((await request(idle, [user("a")])).message.errorMessage).toBe(CLOSED_ERROR);
  });

  test("tool-result requests don't count as messages for the idle timer", async () => {
    const env = setup({ prompts: [{ actions: [{ call: { name: "read", arguments: {} } }, { text: "done" }] }] },
      { firstRequestIdleMs: 150, idleTimeoutMs: 60_000 });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const call = toolCallOf(first.message);
    await request(host, [user("a"), first.message, toolResult(call, "x")]);
    expect(host.requests).toBe(2);
    await Bun.sleep(350);
    expect(host.closed).toBe(true);
  });

  test("a host that has served two requests uses idleTimeoutMs", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "one" }] }, { actions: [{ text: "two" }] }] },
      { firstRequestIdleMs: 100, idleTimeoutMs: 600 });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    await request(host, [user("a"), first.message, user("b")]);
    await Bun.sleep(250);
    expect(host.closed).toBe(false);
    await Bun.sleep(500);
    expect(host.closed).toBe(true);
  });

  test("a failure while a call is held stops the process, and the next request reseeds", async () => {
    const env = setup({ prompts: [{ actions: [{ call: { name: "read", arguments: {} } }] }, { actions: [{ text: "fresh" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const call = toolCallOf(first.message);
    process.kill(host.pid!, "SIGKILL");
    await Bun.sleep(150);
    const second = await request(host, [user("a"), first.message, toolResult(call, "x")]);
    expect(second.text).toBe("fresh");
    expect(env.plans()).toEqual(["no-session", "process-died"]);
  });

  test("the exit handler kills each live process group", async () => {
    const env = setup({ prompts: [{ actions: [{ call: { name: "read", arguments: {} } }] }] });
    const host = env.makeHost();
    await request(host, [user("a")]);
    const pid = host.pid!;
    expect(liveAgentGroups().has(pid)).toBe(true);
    killLiveAgentGroups();
    await Bun.sleep(150);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("SessionHost model selection", () => {
  const modelSets = (env: Env) => env.received("session/set_config_option")
    .filter(message => message.params.configId === "model").map(message => message.params.value);

  test("the bare model after an explicit one restores the model the session started with", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "one" }] }, { actions: [{ text: "two" }] }, { actions: [{ text: "three" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")], { modelId: "claude/sonnet" });
    expect(first.text).toBe("one");
    const second = await request(host, [user("a"), first.message, user("b")], { modelId: "claude" });
    expect(second.text).toBe("two");
    // `opus` is the fake agent's starting value for the model option.
    expect(modelSets(env)).toEqual(["sonnet", "opus"]);
    expect(env.plans()).toEqual(["no-session", "resume"]);
    expect(env.logEvents().filter(entry => entry.event === "model-set").at(-1)).toMatchObject({ model: "opus", restored: true });
    const third = await request(host, [user("a"), first.message, user("b"), second.message, user("c")], { modelId: "claude" });
    expect(third.text).toBe("three");
    expect(modelSets(env)).toEqual(["sonnet", "opus"]);
  });
});

describe("SessionHost with an agent without model choices", () => {
  test("a named model is not sent", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "one" }] }], noModelOption: true });
    const answer = await request(env.makeHost(), [user("a")], { modelId: "claude/sonnet" });
    expect(answer.text).toBe("one");
    expect(env.received("session/set_config_option")).toHaveLength(0);
  });
});

describe("SessionHost startup cancellation", () => {
  test("a request aborted before it starts starts no agent", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "never" }] }] });
    const host = env.makeHost();
    const controller = new AbortController();
    controller.abort();
    const aborted = await request(host, [user("go")], { signal: controller.signal });
    expect(aborted.result).toMatchObject({ kind: "failed", aborted: true });
    expect(env.received("initialize")).toHaveLength(0);
    expect(liveAgentGroups().size).toBe(0);
  });

  for (const method of ["initialize", "session/new"]) {
    test(`an abort while ${method} goes unanswered stops the agent; the next request starts a new one`, async () => {
      const env = setup({ prompts: [{ actions: [{ text: "hello" }] }], hang: { method } });
      const host = env.makeHost();
      const controller = new AbortController();
      const pending = request(host, [user("go")], { signal: controller.signal });
      const pid = await receivedBy(env, method);
      controller.abort();
      const aborted = await pending;
      expect(aborted.result).toMatchObject({ kind: "failed", aborted: true });
      expect(env.received("session/prompt")).toHaveLength(0);
      await expectGone(pid);
      const next = await request(host, [user("go")]);
      expect(next.text).toBe("hello");
      expect(env.received("initialize")).toHaveLength(2);
    });
  }

  test("closing the host while initialize goes unanswered stops the agent", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "never" }] }], hang: { method: "initialize" } });
    const host = env.makeHost();
    const pending = request(host, [user("go")]);
    const pid = await receivedBy(env, "initialize");
    host.close();
    const closed = await pending;
    expect(closed.result.kind).toBe("failed");
    expect(closed.message.errorMessage).toBe(CLOSED_ERROR);
    expect(env.received("session/prompt")).toHaveLength(0);
    await expectGone(pid);
  });

  test("the watchdog ends a request whose initialize goes unanswered", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "never" }] }], hang: { method: "initialize" } }, { streamIdleTimeoutMs: 1000 });
    const host = env.makeHost();
    const stalled = await request(host, [user("go")]);
    expect(stalled.message.errorMessage).toBe(stallError(1000));
    expect(stalled.result).toMatchObject({ kind: "failed", aborted: false });
    expect(env.received("session/prompt")).toHaveLength(0);
    await expectGone(await receivedBy(env, "initialize"));
  });

  test("an abort while the resume path's model selection goes unanswered sends no prompt and stops the agent", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "first" }] }, { actions: [{ text: "never" }] }],
      hang: { method: "session/set_config_option", configId: "model" } });
    const host = env.makeHost();
    const first = await request(host, [user("a")], { modelId: "claude" });
    expect(first.text).toBe("first");
    const controller = new AbortController();
    const pending = request(host, [user("a"), first.message, user("b")], { modelId: "claude/sonnet", signal: controller.signal });
    const pid = await receivedBy(env, "session/set_config_option");
    controller.abort();
    const aborted = await pending;
    expect(aborted.result).toMatchObject({ kind: "failed", aborted: true });
    expect(env.plans()).toEqual(["no-session", "resume"]);
    expect(env.received("initialize")).toHaveLength(1);
    expect(env.received("session/prompt")).toHaveLength(1);
    await expectGone(pid);
  });

  test("the watchdog ends a request whose resume-path model selection goes unanswered", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "first" }] }, { actions: [{ text: "never" }] }],
      hang: { method: "session/set_config_option", configId: "model" } }, { streamIdleTimeoutMs: 1000 });
    const host = env.makeHost();
    const first = await request(host, [user("a")], { modelId: "claude" });
    expect(first.text).toBe("first");
    const stalled = await request(host, [user("a"), first.message, user("b")], { modelId: "claude/sonnet" });
    expect(stalled.message.errorMessage).toBe(stallError(1000));
    expect(env.plans()).toEqual(["no-session", "resume"]);
    expect(env.received("initialize")).toHaveLength(1);
    expect(env.received("session/prompt")).toHaveLength(1);
    await expectGone(await receivedBy(env, "session/set_config_option"));
  });

  test("an abort while a reseed waits for the old agent to exit starts no new agent", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "first" }] }, { actions: [{ text: "never" }] }] });
    const host = env.makeHost();
    const first = await request(host, [user("a")]);
    const controller = new AbortController();
    // The changed system prompt reseeds; `step` is then waiting for the old agent to exit.
    const pending = request(host, [user("a"), first.message, user("b")], { systemPrompt: "other rules", signal: controller.signal });
    controller.abort();
    const aborted = await pending;
    expect(aborted.result).toMatchObject({ kind: "failed", aborted: true });
    expect(env.plans()).toEqual(["no-session", "system-changed"]);
    expect(env.received("session/new")).toHaveLength(1);
    expect(env.received("session/prompt")).toHaveLength(1);
    await expectGone(await receivedBy(env, "initialize"));
  });

  for (const [label, failMethod, modelId] of [
    ["session/new", "session/new", undefined],
    ["model selection", "session/set_config_option", "claude/sonnet"],
  ] as const) {
    test(`a start that fails at ${label} stops the agent and closes the bridge at once`, async () => {
      const env = setup({ prompts: [{ actions: [{ text: "never" }] }], failMethod });
      const host = env.makeHost();
      const failed = await request(host, [user("a")], modelId ? { modelId } : {});
      expect(failed.result).toMatchObject({ kind: "failed", aborted: false });
      expect(env.received("session/prompt")).toHaveLength(0);
      await expectTornDownNow(env, host);
    });
  }
});

describe("hostFor", () => {
  test("keeps hosts in providerSessionState when given, and OMP's close() stops them", async () => {
    const env = setup({ prompts: [{ actions: [{ text: "x" }] }] });
    const state = new Map();
    const create = (onClosed: (host: SessionHost) => void) => env.makeHost({ onClosed });
    const found = hostFor("s1", "claude", { providerSessionState: state }, create);
    expect(found.host).toBeDefined();
    expect(state.get("omp-acp-provider:claude:s1")).toBe(found.host);
    expect(hostFor("s1", "claude", { providerSessionState: state }, create).host).toBe(found.host!);
    await request(found.host!, [user("a")]);
    state.get("omp-acp-provider:claude:s1").close();
    expect(found.host!.closed).toBe(true);
    expect(state.has("omp-acp-provider:claude:s1")).toBe(false);
  });

  test("without providerSessionState, requests with one session id reach one host; releaseSession closes it", () => {
    const env = setup({ prompts: [] });
    const create = (onClosed: (host: SessionHost) => void) => env.makeHost({ onClosed });
    const first = hostFor("s2", "claude", {}, create).host!;
    expect(hostFor("s2", "claude", {}, create).host).toBe(first);
    first.releaseSession("other");
    expect(first.closed).toBe(false);
    first.releaseSession("omp-session");
    expect(first.closed).toBe(true);
    expect(hostFor("s2", "claude", {}, create).host).not.toBe(first);
  });

  test("a third host closes the least recently used idle host; with both busy, none is given", async () => {
    const env = setup({ prompts: [{ actions: [{ call: { name: "read", arguments: {} } }] }, { actions: [{ call: { name: "read", arguments: {} } }] }] });
    const create = (onClosed: (host: SessionHost) => void) => env.makeHost({ onClosed });
    const a = hostFor("a", "claude", {}, create).host!;
    a.lastUsed = 1;
    const b = hostFor("b", "claude", {}, create).host!;
    b.lastUsed = 2;
    const c = hostFor("c", "claude", {}, create).host!;
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(false);
    await request(b, [user("x")]);
    await request(c, [user("y")]);
    expect(b.busy && c.busy).toBe(true);
    expect(hostFor("d", "claude", {}, create)).toEqual({ host: undefined, reason: "host-cap-full" });
  });
});

describe("SessionHost with Kiro's profile", () => {
  const MODES = ["vibe", "omp-acp-provider"];
  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  /** A host for an agent configured as Kiro, with HOME in the test directory for the Kiro agent file. */
  function setupKiro(script: ScriptOptions & Record<string, unknown>, hostOptions: Partial<SessionHostOptions> = {},
    agentFields: Partial<AgentConfig> = {}) {
    const env = setup({ modes: MODES, kiroCancelOnSecondPrompt: true, ...script } as ScriptOptions, hostOptions);
    process.env.HOME = env.dir;
    process.env.PI_CODING_AGENT_DIR = env.dir;
    Object.assign(env.agent, {
      id: "kiro", name: "Kiro CLI",
      capabilities: { bridgeOnlyPermissions: true, kiroAgentMode: true, kiroLimitRecognition: true, persistentSession: true,
        lateModelOption: true },
    }, agentFields);
    const reseeds: [string, number | undefined][] = [];
    // The profile is built here, after the agent fields are set, with a version read that starts no process.
    const makeHost = (overrides: Partial<SessionHostOptions> = {}) => env.makeHost({
      profile: { ...profileFor(env.agent), agentVersion: async () => "fake-1.0" },
      onReseed: (reason, percent) => reseeds.push([reason, percent]), ...overrides,
    });
    return { ...env, makeHost, reseeds };
  }
  const kiroRequest = (host: SessionHost, messages: Message[], options: Parameters<typeof request>[2] = {}) =>
    request(host, messages, { modelId: "kiro/sonnet", ...options });
  const bridgedNotices = (name: string) => [
    // Kiro loads a deferred MCP tool first, then calls it (check K9).
    { toolNotice: { title: "Tool Load", kiro: { rawInputId: `tool::omp-native-tools::${name}` } } },
    { toolNotice: { title: `@omp-native-tools/${name}`, kiro: { serverName: "omp-native-tools" } } },
  ];

  test("CUJ 1: three requests across two held calls send one session/prompt to a locked session", async () => {
    const env = setupKiro({ prompts: [{ actions: [
      ...bridgedNotices("read"), { call: { name: "read", arguments: { path: "1" } }, echo: true },
      ...bridgedNotices("bash"), { call: { name: "bash", arguments: { command: "ls" } }, echo: true },
      { text: " done" },
    ] }] });
    const host = env.makeHost();
    const history: Message[] = [user("look around")];
    const first = await kiroRequest(host, history);
    const firstCall = toolCallOf(first.message);
    history.push(first.message, toolResult(firstCall, "file 1"));
    const second = await kiroRequest(host, history);
    const secondCall = toolCallOf(second.message);
    history.push(second.message, toolResult(secondCall, "a b c"));
    const third = await kiroRequest(host, history);
    expect(third.text).toBe("result: a b c done");
    expect(env.received("session/prompt")).toHaveLength(1);
    expect(env.plans()).toEqual(["no-session", "resume", "resume"]);
    expect(env.logEvents().some(entry => entry.event === "builtin-tool-seen")).toBe(false);

    const [sessionNew] = env.received("session/new");
    expect(sessionNew.params._meta).toBeUndefined();
    expect(sessionNew.params.mcpServers).toEqual([{
      type: "http", name: "omp-native-tools", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/),
      headers: [{ name: "Authorization", value: expect.stringMatching(/^Bearer /) }],
    }]);
    expect(env.received("session/set_config_option").map(message => [message.params.configId, message.params.value]))
      .toEqual([["mode", "omp-acp-provider"], ["model", "sonnet"]]);
    const seed = env.received("session/prompt")[0].params.prompt as { type: string; text: string }[];
    expect(seed[0]!.text).toStartWith("Instructions from the application you are running inside (OMP, a coding-agent host):\n\n");
    expect(seed[0]!.text).toContain("system rules");
    expect(promptText(env.received("session/prompt")[0])).toContain("look around");
    expect(env.logEvents().some(entry => entry.event === "kiro-agent-file")).toBe(true);
  });

  test("a bridged call recognized by _meta.kiro.serverName alone logs nothing; a built-in one is logged", async () => {
    const env = setupKiro({ prompts: [{ actions: [
      { toolNotice: { title: "Running a tool", kiro: { serverName: "omp-native-tools" } } },
      { toolNotice: { title: "shell", kiro: {} } },
      { text: "ok" },
    ] }] });
    await kiroRequest(env.makeHost(), [user("a")]);
    expect(env.logEvents().filter(entry => entry.event === "builtin-tool-seen").map(entry => entry.toolName)).toEqual(["shell"]);
  });

  test("with inputHandover false, a tool result with new input reseeds with input-during-hold and reports the last context percentage", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ sessionInfo: { percent: 41.6 } }, { call: { name: "bash", arguments: { command: "make" } } }] },
      { actions: [{ text: "replayed" }] },
    ] }, {}, { inputHandover: false });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("build")]);
    const call = toolCallOf(first.message);
    const second = await kiroRequest(host, [user("build"), first.message, toolResult(call, "build output"), user("use -j4")]);
    expect(second.text).toBe("replayed");
    expect(env.plans()).toEqual(["no-session", "input-during-hold"]);
    expect(env.reseeds).toEqual([["no-session", undefined], ["input-during-hold", 41.6]]);
    expect(env.records().some(entry => entry.event === "cancelledBySecondPrompt")).toBe(false);
    const replay = promptText(env.received("session/prompt")[1]);
    expect(replay).toContain("build output");
    expect(replay).toContain("use -j4");
    expect(env.received("session/new")).toHaveLength(2);
  });

  test("with queued siblings, input reseeds with input-with-siblings, and with no context percentage yet the reseed reports none", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ calls: [{ name: "read", arguments: { path: "1" } }, { name: "read", arguments: { path: "2" } }] }] },
      { actions: [{ text: "replayed" }] },
    ] });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("read both")]);
    const call = toolCallOf(first.message);
    await Bun.sleep(200);
    await kiroRequest(host, [user("read both"), first.message, toolResult(call, "one"), user("stop")]);
    expect(env.reseeds.at(-1)).toEqual(["input-with-siblings", undefined]);
  });

  test("CUJ 2, Claude's profile: the same request still hands over with a second session/prompt", async () => {
    const reseeds: string[] = [];
    const env = setup({ prompts: [
      { actions: [{ call: { name: "read", arguments: {} } }] },
      { actions: [{ text: "saw the input" }] },
    ] });
    const host = env.makeHost({ onReseed: reason => reseeds.push(reason) });
    const first = await request(host, [user("a")]);
    const call = toolCallOf(first.message);
    await request(host, [user("a"), first.message, toolResult(call, "x"), user("also this")]);
    expect(env.received("session/prompt")).toHaveLength(2);
    expect(reseeds).toEqual(["no-session"]);
  });

  describe("the handover of input during a held call (H1)", () => {
    const held = { call: { name: "bash", arguments: { command: "make" } } };
    const handovers = (env: Env) => env.logEvents().filter(entry => entry.event === "handover");
    const isIn = (method: string) => (entry: Record<string, any>) => entry.dir === "in" && entry.message.method === method;
    async function until(check: () => boolean, what: string): Promise<void> {
      for (let attempt = 0; attempt < 300; attempt++) {
        if (check()) return;
        await Bun.sleep(10);
      }
      throw new Error(`timed out waiting for ${what}`);
    }

    /** Sends a request that ends in the held call, then one with its result plus new input. */
    async function handOver(env: ReturnType<typeof setupKiro>, options: {
      host?: Partial<SessionHostOptions>; isError?: boolean; beforeSecond?: (host: SessionHost) => Promise<void>;
      signal?: AbortSignal;
    } = {}) {
      const host = env.makeHost({ handoverTimeoutMs: 300, ...options.host });
      const first = await kiroRequest(host, [user("build")]);
      const call = toolCallOf(first.message);
      await options.beforeSecond?.(host);
      const history = [user("build"), first.message, toolResult(call, "build output", options.isError), user("use -j4")];
      const second = await kiroRequest(host, history, options.signal ? { signal: options.signal } : {});
      return { host, first, second };
    }

    test("1. the held call's result and the input continue the same session, cancel before the input", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "ok" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("ok");
      expect(env.received("session/new")).toHaveLength(1);
      const prompts = env.received("session/prompt");
      expect(prompts).toHaveLength(2);
      const records = env.records();
      const secondPromptAt = records.map((entry, index) => [entry, index] as const).filter(([entry]) => isIn("session/prompt")(entry))[1]![1];
      const cancelAt = records.findIndex(isIn("session/cancel"));
      expect(cancelAt).toBeGreaterThan(-1);
      expect(cancelAt).toBeLessThan(secondPromptAt);
      expect(promptText(prompts[1])).toContain("use -j4");
      expect(promptText(prompts[1])).not.toContain("build output");
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "sent", toolCallId: expect.stringMatching(/^tc-/), terminalStatus: "completed",
        firstStopReason: "cancelled", tool: "bash" })]);
      expect(env.plans()).toEqual(["no-session", "resume"]);
      expect(env.logEvents().find(entry => entry.event === "plan" && entry.handover)).toBeDefined();
      expect(env.logEvents().find(entry => entry.event === "cancel")).toMatchObject({ handover: true });
      expect(env.reseeds).toEqual([["no-session", undefined]]);
    });

    for (const stray of ["toolLoad", "sameName"] as const) {
      test(`2. a stray terminal update (${stray}) right after the result doesn't send the cancel`, async () => {
        const env = setupKiro({ kiroToolUpdates: { terminalDelayMs: 150, strayTerminalAfterResult: stray },
          prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "ok" }] }] });
        const { second } = await handOver(env);
        expect(second.text).toBe("ok");
        const result = env.records().find(entry => entry.event === "toolResult")!;
        const cancel = env.records().find(isIn("session/cancel"))!;
        expect(cancel.at - result.at).toBeGreaterThanOrEqual(100);
        expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "sent" })]);
      });
    }

    test("3. text and thinking in the window are dropped and counted", async () => {
      const env = setupKiro({ kiroToolUpdates: { terminalDelayMs: 50 },
        prompts: [{ actions: [held, { text: "STALE" }, { thought: "hmm" }, { wait: true }] }, { actions: [{ text: "ok" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("ok");
      expect(handovers(env)[0]).toMatchObject({ outcome: "sent", droppedTextChars: 5, droppedThinkingChars: 3 });
    });

    test("4. a call in the window is refused as superseded and never reaches OMP", async () => {
      const env = setupKiro({ kiroToolUpdates: { terminalDelayMs: 200 }, prompts: [
        { actions: [held, { startCall: { name: "read", arguments: { path: "x" } } }, { wait: true }] },
        { actions: [{ text: "ok" }] },
      ] });
      const { second } = await handOver(env);
      expect(second.text).toBe("ok");
      expect(second.message.content.some(part => part.type === "toolCall")).toBe(false);
      expect(handovers(env)[0]).toMatchObject({ outcome: "sent", refusedCalls: 1 });
      expect(env.logEvents().find(entry => entry.event === "call-superseded")).toMatchObject({ tool: "read" });
      const records = env.records();
      const refused = records.find(entry => entry.event === "toolResult" && entry.name === "read")!;
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain("Superseded");
      expect(records.indexOf(refused)).toBeLessThan(records.findIndex(isIn("session/cancel")));
    });

    test("5. a first prompt that ends on its own sends the input with no cancel", async () => {
      const env = setupKiro({ kiroToolUpdates: { terminalDelayMs: 200 }, prompts: [{ actions: [held] }, { actions: [{ text: "ok" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("ok");
      expect(env.records().some(isIn("session/cancel"))).toBe(false);
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "run-ended", firstStopReason: "end_turn" })]);
    });

    test("6. no terminal update within the limit restarts with handover-timeout", async () => {
      const env = setupKiro({ kiroToolUpdates: { omitTerminal: true },
        prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "replayed" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("replayed");
      expect(env.plans()).toEqual(["no-session", "resume", "handover-timeout"]);
      expect(env.reseeds.at(-1)?.[0]).toBe("handover-timeout");
      const replay = promptText(env.received("session/prompt")[1]);
      expect(replay).toContain("build output");
      expect(replay).toContain("use -j4");
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "timeout", terminalStatus: null, sendMs: null })]);
    });

    test("7. a failed terminal status hands over as a completed one", async () => {
      const env = setupKiro({ kiroToolUpdates: { terminalStatus: "failed" },
        prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "ok" }] }] });
      const { second } = await handOver(env, { isError: true });
      expect(second.text).toBe("ok");
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "sent", terminalStatus: "failed" })]);
    });

    test("8. Kiro refusing the input restarts with handover-refused, with one handover event", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, refusePromptAfterCancel: { message: "busy" },
        prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "replayed" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("replayed");
      expect(env.plans()).toEqual(["no-session", "resume", "handover-refused"]);
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "refused" })]);
    });

    test("9. an abort during the wait sends no input", async () => {
      const env = setupKiro({ kiroToolUpdates: { omitTerminal: true }, prompts: [{ actions: [held, { wait: true }] }] });
      const controller = new AbortController();
      const pending = handOver(env, { signal: controller.signal, beforeSecond: async () => {
        void until(() => env.logEvents().some(entry => entry.event === "hold-end"), "hold-end").then(() => controller.abort());
      } });
      const { second } = await pending;
      expect(second.result).toMatchObject({ kind: "failed", aborted: true });
      expect(env.received("session/prompt")).toHaveLength(1);
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "aborted" })]);
    });

    test("11. hold-start names the matched ACP call; the window's updates and the version are logged", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "ok" }] }] });
      await handOver(env, { beforeSecond: () => until(() => env.logEvents().some(entry => entry.event === "agent-version"), "agent-version") });
      const holdStart = env.logEvents().find(entry => entry.event === "hold-start")!;
      expect(holdStart.toolCallId).toMatch(/^tc-/);
      expect(env.logEvents().find(entry => entry.event === "agent-version")).toMatchObject({ agent: "kiro", version: "fake-1.0", source: "cli" });
      const updates = env.logEvents().filter(entry => entry.event === "handover-tool-update");
      expect(updates).toContainEqual(expect.objectContaining({ toolCallId: holdStart.toolCallId, status: "completed" }));
      expect(handovers(env)[0]).toMatchObject({ toolCallId: holdStart.toolCallId, agentVersion: "fake-1.0" });
    });

    test("11. a version read that hasn't finished logs agentVersion null", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "ok" }] }] });
      await handOver(env, { host: { profile: { ...profileFor(env.agent), agentVersion: () => new Promise(() => {}) } } });
      expect(handovers(env)[0]).toMatchObject({ outcome: "sent", agentVersion: null });
    });

    test("13. a first prompt that fails during the wait restarts with handover-refused", async () => {
      const env = setupKiro({ kiroToolUpdates: { terminalDelayMs: 100 },
        prompts: [{ actions: [held, { error: { message: "boom" } }] }, { actions: [{ text: "replayed" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("replayed");
      expect(env.plans()).toEqual(["no-session", "resume", "handover-refused"]);
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "first-failed" })]);
    });

    test("14. a first prompt that ignores the cancel ends in handover-timeout", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, ignoreCancel: true,
        prompts: [{ actions: [held, { wait: true }] }, { actions: [{ text: "replayed" }] }] });
      const { second } = await handOver(env);
      expect(second.text).toBe("replayed");
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "timeout", terminalStatus: "completed" })]);
    });

    test("15. among same-name ACP calls, the one with the held call's arguments is matched", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, prompts: [
        { actions: [{ bridgedToolCall: { name: "bash", arguments: { command: "other" } } }, held, { wait: true }] },
        { actions: [{ text: "ok" }] },
      ] });
      await handOver(env);
      const holdStart = env.logEvents().find(entry => entry.event === "hold-start")!;
      expect(holdStart.toolCallId).toMatch(/^tc-/);
      expect(handovers(env)[0]).toMatchObject({ outcome: "sent", toolCallId: holdStart.toolCallId });
    });

    test("16. a failure after the input prompt's first output takes the ordinary error path", async () => {
      const env = setupKiro({ kiroToolUpdates: {}, prompts: [
        { actions: [held, { wait: true }] },
        { actions: [{ text: "partial" }, { error: { message: "boom" } }] },
      ] });
      const { second } = await handOver(env);
      expect(second.result.kind).toBe("failed");
      expect(second.message.errorMessage).toContain("boom");
      expect(env.plans()).toEqual(["no-session", "resume"]);
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "sent" })]);
    });

    test("17. the process exiting during the wait ends the handover as aborted", async () => {
      const env = setupKiro({ kiroToolUpdates: { omitTerminal: true }, prompts: [{ actions: [held, { sleep: 100 }, { exit: 1 }] }] });
      const { second } = await handOver(env);
      expect(second.result.kind).toBe("failed");
      expect(handovers(env)).toEqual([expect.objectContaining({ outcome: "aborted" })]);
    });
  });

  test("a session that can't be locked fails before any prompt", async () => {
    const env = setupKiro({ modes: ["vibe"], prompts: [{ actions: [{ text: "never" }] }] });
    const host = env.makeHost();
    const failed = await kiroRequest(host, [user("a")]);
    expect(failed.result.kind).toBe("failed");
    expect(failed.message.errorMessage).toContain("could not run this session in the agent omp-acp-provider");
    expect(env.received("session/prompt")).toHaveLength(0);
    expect(env.logEvents().some(entry => entry.event === "mode-not-locked")).toBe(true);
    expect(failed.message.errorMessage).toEndWith(`Check ${join(env.dir, "acp-provider", "kiro-home", "agents", "omp-acp-provider.json")}.`);
    await expectTornDownNow(env, host);
  });

  test("the bare model after an explicit one restores Kiro's starting model", async () => {
    const env = setupKiro({ prompts: [{ actions: [{ text: "one" }] }, { actions: [{ text: "two" }] }] });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("a")]);
    expect(first.text).toBe("one");
    const second = await request(host, [user("a"), first.message, user("b")], { modelId: "kiro" });
    expect(second.text).toBe("two");
    expect(env.received("session/set_config_option").map(message => [message.params.configId, message.params.value]))
      .toEqual([["mode", "omp-acp-provider"], ["model", "sonnet"], ["model", "opus"]]);
  });

  describe("when session/new comes without the model list", () => {
    const late = { noModelOption: true, earlyModelSelection: "taken", lateModelOptionMs: 50 };
    const twoPrompts = [{ actions: [{ text: "one" }] }, { actions: [{ text: "two" }] }];
    /** The list comes from a timer in the fake agent's process, so its record is polled for, as in `receivedBy`. */
    const lateListSent = async (env: ReturnType<typeof setupKiro>) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        if (env.records().some(entry => entry.event === "lateModelList")) return;
        await Bun.sleep(10);
      }
      throw new Error("the fake agent never sent its late model list");
    };
    const modelSets = (env: ReturnType<typeof setupKiro>) => env.received("session/set_config_option")
      .filter(message => message.params.configId === "model").map(message => message.params.value);

    for (const [label, secondModel, sets, plans] of [
      ["the requested model is selected once and kept", "kiro/sonnet", ["sonnet"], ["no-session", "resume"]],
      ["another model can be selected later", "kiro/opus", ["sonnet", "opus"], ["no-session", "resume"]],
      // The default model is unknown, so only a new session gets back to it.
      ["the bare model after an explicit one starts a new session", "kiro", ["sonnet"], ["no-session", "model-changed"]],
    ] as const) {
      test(label, async () => {
        const env = setupKiro({ ...late, prompts: twoPrompts });
        const host = env.makeHost();
        const first = await kiroRequest(host, [user("a")]);
        expect(first.text).toBe("one");
        await lateListSent(env);
        const second = await kiroRequest(host, [user("a"), first.message, user("b")], { modelId: secondModel });
        expect(second.text).toBe("two");
        expect(modelSets(env)).toEqual([...sets]);
        expect(env.plans()).toEqual([...plans]);
        expect(env.received("session/new")).toHaveLength(plans[1] === "resume" ? 1 : 2);
      });
    }

    test("a selection Kiro doesn't confirm fails before any prompt", async () => {
      const env = setupKiro({ ...late, earlyModelSelection: "ignored", prompts: [{ actions: [{ text: "never" }] }] });
      const host = env.makeHost();
      const failed = await kiroRequest(host, [user("a")]);
      expect(failed.result).toMatchObject({ kind: "failed", aborted: false });
      expect(failed.message.errorMessage).toContain("did not switch to the model sonnet");
      expect(env.received("session/prompt")).toHaveLength(0);
      await expectTornDownNow(env, host);
    });
  });

  test("an abort while the mode lock goes unanswered stops the agent and sends no prompt", async () => {
    const env = setupKiro({ prompts: [{ actions: [{ text: "never" }] }], hang: { method: "session/set_config_option", configId: "mode" } });
    const host = env.makeHost();
    const controller = new AbortController();
    const pending = kiroRequest(host, [user("a")], { signal: controller.signal });
    const pid = await receivedBy(env, "session/set_config_option");
    controller.abort();
    const aborted = await pending;
    expect(aborted.result).toMatchObject({ kind: "failed", aborted: true });
    expect(env.received("session/prompt")).toHaveLength(0);
    await expectGone(pid);
  });

  test("the watchdog ends a reseed from a held call whose initialize goes unanswered", async () => {
    const env = setupKiro({ prompts: [{ actions: [{ call: { name: "bash", arguments: { command: "make" } } }] }],
      hang: { method: "initialize", skip: 1 } }, { streamIdleTimeoutMs: 1000 }, { inputHandover: false });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("build")]);
    const call = toolCallOf(first.message);
    const stalled = await kiroRequest(host, [user("build"), first.message, toolResult(call, "build output"), user("use -j4")]);
    expect(stalled.message.errorMessage).toBe(stallError(1000));
    expect(env.plans()).toEqual(["no-session", "input-during-hold"]);
    expect(env.received("session/prompt")).toHaveLength(1);
    await expectGone(await receivedBy(env, "initialize", 2));
  });

  test("CUJ 5: a Kiro usage-limit error on a held call's run keeps data.errorType and clears the ledger", async () => {
    const env = setupKiro({ prompts: [{ actions: [
      { call: { name: "read", arguments: {} } },
      { error: { code: -32000, message: "You've reached your monthly usage limit.", data: { errorType: "UsageLimitReachedError" } } },
    ] }] });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("a")]);
    const call = toolCallOf(first.message);
    const second = await kiroRequest(host, [user("a"), first.message, toolResult(call, "x")]);
    expect(second.result.kind).toBe("failed");
    const error = (second.result as { error: unknown }).error as { data?: { errorType?: string } };
    expect(error.data?.errorType).toBe("UsageLimitReachedError");
    expect(host.ledger.ledger).toBeUndefined();
  });

  test("a hold expiry reseeds as for Claude", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ call: { name: "bash", arguments: { command: "make" } } }] },
      { actions: [{ text: "continued after replay" }] },
    ] }, { holdLimitMs: 150 });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("build")]);
    const call = toolCallOf(first.message);
    await Bun.sleep(400);
    expect(host.state).toBe("dead");
    const second = await kiroRequest(host, [user("build"), first.message, toolResult(call, "build finished")]);
    expect(second.text).toBe("continued after replay");
    expect(env.plans()).toEqual(["no-session", "process-died"]);
    expect(env.logEvents().some(entry => entry.event === "hold-expired")).toBe(true);
  });

  test("a dropped held call closes the session, and the next request reseeds", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ dropCall: { name: "read", arguments: {} } }, { wait: true }] },
      { actions: [{ text: "after the drop" }] },
    ] });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("a")]);
    const call = toolCallOf(first.message);
    await Bun.sleep(300);
    expect(env.logEvents().some(entry => entry.event === "held-call-dropped")).toBe(true);
    expect(host.state).toBe("dead");
    const second = await kiroRequest(host, [user("a"), first.message, toolResult(call, "x")]);
    expect(second.text).toBe("after the drop");
  });

  const usageOf = (reply: Awaited<ReturnType<typeof request>>) => reply.message.usage.contextTokens;

  test("CUJ 4: the context figure is Kiro's percentage scaled so 80% is the full window, and nothing before the first", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ text: "no percentage yet" }] },
      { actions: [{ sessionInfo: { percent: 40 } }, { text: "forty" }] },
      { actions: [{ sessionInfo: { percent: 90 } }, { text: "ninety" }] },
    ] });
    const host = env.makeHost();
    const history: Message[] = [user("a")];
    const first = await kiroRequest(host, history);
    expect(usageOf(first)).toBeUndefined();
    history.push(first.message, user("b"));
    const second = await kiroRequest(host, history);
    expect(usageOf(second)).toBe(100_000);
    history.push(second.message, user("c"));
    expect(usageOf(await kiroRequest(host, history))).toBe(200_000);
  });

  test("CUJ 4: a Kiro compaction during a step reports the full window until OMP compacts, then reseeds with agent-compacted", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ sessionInfo: { percent: 76 } }, { text: "working" }, { sessionInfo: { percent: 20 } },
        { call: { name: "read", arguments: {} }, echo: true }, { sessionInfo: { percent: 22 } }, { text: " more" }] },
      { actions: [{ sessionInfo: { percent: 5 } }, { text: "fresh" }] },
    ] });
    const host = env.makeHost();
    const history: Message[] = [user("long task")];
    const first = await kiroRequest(host, history);
    expect(first.message.stopReason).toBe("toolUse");
    expect(usageOf(first)).toBe(200_000);
    expect(env.logEvents().find(entry => entry.event === "kiro-compacted")).toMatchObject({ from: 76, to: 20 });
    history.push(first.message, toolResult(toolCallOf(first.message), "x"));
    const second = await kiroRequest(host, history);
    expect(usageOf(second)).toBe(200_000);
    const compacted: Message[] = [user("summary of the long task"), user("go on")];
    const third = await kiroRequest(host, compacted);
    expect(third.text).toBe("fresh");
    expect(env.plans()).toEqual(["no-session", "resume", "agent-compacted"]);
    expect(usageOf(third)).toBe(12_500);
  });

  test("CUJ 4: a Kiro compaction while a call is held is reported on the next step", async () => {
    const env = setupKiro({ prompts: [{ actions: [
      { sessionInfo: { percent: 70 } }, { startCall: { name: "bash", arguments: {} } }, { sleep: 150 },
      { sessionInfo: { percent: 15 } }, { awaitCalls: true, echo: true },
    ] }] });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("a")]);
    expect(usageOf(first)).toBe(175_000);
    await Bun.sleep(300);
    const second = await kiroRequest(host, [user("a"), first.message, toolResult(toolCallOf(first.message), "done")]);
    expect(second.text).toBe("result: done");
    expect(usageOf(second)).toBe(200_000);
  });

  test("CUJ 3: a result at the limit is answered; one character more reseeds with the whole result in the replay", async () => {
    const env = setupKiro({ kiroTruncateResults: true, prompts: [
      { actions: [{ call: { name: "read", arguments: { path: "1" } } }, { call: { name: "read", arguments: { path: "2" } } }] },
      { actions: [{ text: "read it all" }] },
    ] });
    const host = env.makeHost();
    const history: Message[] = [user("read two files")];
    const first = await kiroRequest(host, history);
    history.push(first.message, toolResult(toolCallOf(first.message), "a".repeat(29_000)));
    const second = await kiroRequest(host, history);
    expect(env.records().filter(entry => entry.event === "toolResult")[0]?.text).toHaveLength(29_000);
    const big = `${"b".repeat(29_000)}MIDDLE-MARKER`;
    history.push(second.message, toolResult(toolCallOf(second.message), big));
    const third = await kiroRequest(host, history);
    expect(third.text).toBe("read it all");
    expect(env.plans()).toEqual(["no-session", "resume", "result-too-large"]);
    expect(promptText(env.received("session/prompt")[1])).toContain("MIDDLE-MARKER");
    expect(env.logEvents().find(entry => entry.event === "result-too-large")).toMatchObject({ chars: 29_013, limit: 29_000 });
  });

  test("credits: each step reports the increase in Kiro's running total, so a run's credits land on its last step", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ call: { name: "read", arguments: {} }, echo: true }, { text: " done" }, { sessionCredits: 0.12 }] },
      { actions: [{ text: "again" }, { sessionCredits: 0.2 }] },
    ] });
    const host = env.makeHost();
    const history: Message[] = [user("a")];
    const first = await kiroRequest(host, history);
    expect(first.message.usage.credits).toBeUndefined();
    history.push(first.message, toolResult(toolCallOf(first.message), "x"));
    const second = await kiroRequest(host, history);
    expect(second.message.usage.credits?.cost).toBeCloseTo(0.12);
    history.push(second.message, user("b"));
    const third = await kiroRequest(host, history);
    expect(third.message.usage.credits?.cost).toBeCloseTo(0.08);
  });

  test("credits: a replaced session's unreported credits go on the next step", async () => {
    const env = setupKiro({ prompts: [
      { actions: [{ startCall: { name: "bash", arguments: {} } }, { sleep: 100 }, { sessionCredits: 0.05 }, { awaitCalls: true }] },
      { actions: [{ text: "replayed" }, { sessionCredits: 0.03 }] },
    ] }, {}, { inputHandover: false });
    const host = env.makeHost();
    const first = await kiroRequest(host, [user("a")]);
    expect(first.message.usage.credits).toBeUndefined();
    await Bun.sleep(200);
    const second = await kiroRequest(host, [user("a"), first.message, toolResult(toolCallOf(first.message), "x"), user("steer")]);
    expect(env.plans()).toEqual(["no-session", "input-during-hold"]);
    expect(second.message.usage.credits?.cost).toBeCloseTo(0.08);
  });
});
