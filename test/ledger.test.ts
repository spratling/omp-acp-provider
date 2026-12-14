import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Message, Tool, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { clear, planRequest, recordReseed, recordStep, systemKeyOf, toolsKeyOf, type HostLedger, type HostState } from "../src/ledger";
import { inputPromptBlocks, replayBlocks } from "../src/prompt-render";

const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: 1 }) as UserMessage;
const assistant = (text: string, toolCallId?: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }, ...(toolCallId ? [{ type: "toolCall" as const, id: toolCallId, name: "read", arguments: { path: "a" } }] : [])],
  api: "omp-acp-agent", provider: "acp-claude", model: "claude/opus",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: toolCallId ? "toolUse" : "stop", timestamp: 2,
}) as AssistantMessage;
const toolResult = (toolCallId: string, text = "file body"): ToolResultMessage => ({
  role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 3,
}) as ToolResultMessage;

const tools = [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }] as unknown as Tool[];
const systemKey = systemKeyOf("system");
const toolsKey = toolsKeyOf(tools);
const request = { model: "opus", systemKey, toolsKey };
const openHost = { state: "open" as HostState, callHeld: false, model: "opus" };

function freshLedger(messages: Message[], reply: AssistantMessage, pending?: string): HostLedger {
  const state: HostLedger = {};
  recordReseed(state, systemKey, toolsKey);
  recordStep(state, messages, reply, pending);
  return state;
}

describe("planRequest", () => {
  test("resumes with new input only", () => {
    const first = [user("hi")];
    const state = freshLedger(first, assistant("hello"));
    const plan = planRequest([...first, assistant("hello"), user("next")], request, state, openHost);
    expect(plan).toMatchObject({ kind: "resume", input: [{ role: "user", content: "next" }] });
    expect((plan as { toolResult?: unknown }).toolResult).toBeUndefined();
  });

  test("resumes with a tool result only", () => {
    const first = [user("read a")];
    const state = freshLedger(first, assistant("reading", "call-1"), "call-1");
    const plan = planRequest([...first, assistant("reading", "call-1"), toolResult("call-1")], request, state,
      { ...openHost, callHeld: true });
    expect(plan).toMatchObject({ kind: "resume", toolResult: { toolCallId: "call-1" }, input: [] });
  });

  test("resumes with a tool result followed by input", () => {
    const first = [user("read a")];
    const state = freshLedger(first, assistant("reading", "call-1"), "call-1");
    const plan = planRequest([...first, assistant("reading", "call-1"), toolResult("call-1"), user("also b")], request, state,
      { ...openHost, callHeld: true });
    expect(plan).toMatchObject({ kind: "resume", toolResult: { toolCallId: "call-1" }, input: [{ content: "also b" }] });
  });

  test("a pruned tool result still resumes", () => {
    const first = [user("read a"), assistant("reading", "call-1"), toolResult("call-1", "long body")];
    const state = freshLedger(first, assistant("done"));
    const pruned = { ...toolResult("call-1", "[pruned]"), prunedAt: 5 } as ToolResultMessage;
    const plan = planRequest([user("read a"), assistant("reading", "call-1"), pruned, assistant("done"), user("next")], request, state, openHost);
    expect(plan.kind).toBe("resume");
  });

  test("gives each host state its reseed reason", () => {
    const state = freshLedger([user("hi")], assistant("hello"));
    const messages = [user("hi"), assistant("hello"), user("next")];
    expect(planRequest(messages, request, state, { ...openHost, state: "closed" })).toEqual({ kind: "reseed", reason: "no-session" });
    expect(planRequest(messages, request, state, { ...openHost, state: "dead" })).toEqual({ kind: "reseed", reason: "process-died" });
  });

  test("after clear, any request reseeds with run-failed", () => {
    const state = freshLedger([user("hi")], assistant("hello"));
    clear(state);
    expect(planRequest([user("hi"), assistant("hello"), user("next")], request, state, openHost))
      .toEqual({ kind: "reseed", reason: "run-failed" });
  });

  test("a model change reseeds only while a call is held", () => {
    const first = [user("read a")];
    const state = freshLedger(first, assistant("reading", "call-1"), "call-1");
    const messages = [...first, assistant("reading", "call-1"), toolResult("call-1")];
    expect(planRequest(messages, { ...request, model: "sonnet" }, state, { ...openHost, callHeld: true }))
      .toEqual({ kind: "reseed", reason: "model-changed" });
    const plain = freshLedger([user("hi")], assistant("hello"));
    expect(planRequest([user("hi"), assistant("hello"), user("x")], { ...request, model: "sonnet" }, plain, openHost).kind).toBe("resume");
  });

  test("a changed system prompt or tool list reseeds", () => {
    const state = freshLedger([user("hi")], assistant("hello"));
    const messages = [user("hi"), assistant("hello"), user("next")];
    expect(planRequest(messages, { ...request, systemKey: systemKeyOf("other") }, state, openHost))
      .toEqual({ kind: "reseed", reason: "system-changed" });
    expect(planRequest(messages, { ...request, toolsKey: toolsKeyOf([]) }, state, openHost))
      .toEqual({ kind: "reseed", reason: "tools-changed" });
  });

  test("turns written by another model reseed with history-diverged", () => {
    const state = freshLedger([user("hi")], assistant("hello"));
    const otherModel = { ...assistant("from the fallback"), model: "kiro" } as AssistantMessage;
    expect(planRequest([user("hi"), assistant("hello"), user("q"), otherModel, user("back")], request, state, openHost))
      .toEqual({ kind: "reseed", reason: "history-diverged" });
    expect(planRequest([user("edited"), assistant("hello"), user("next")], request, state, openHost))
      .toEqual({ kind: "reseed", reason: "history-diverged" });
  });

  test("after a Kiro compaction, a changed history reseeds with agent-compacted, and a matching one resumes", () => {
    const state = freshLedger([user("hi")], assistant("hello"));
    const compactedHost = { ...openHost, compacted: true };
    expect(planRequest([user("summary"), user("next")], request, state, compactedHost))
      .toEqual({ kind: "reseed", reason: "agent-compacted" });
    expect(planRequest([user("hi"), assistant("hello"), user("next")], request, state, compactedHost).kind).toBe("resume");
  });

  test("a pending call needs its result first", () => {
    const first = [user("read a")];
    const state = freshLedger(first, assistant("reading", "call-1"), "call-1");
    expect(planRequest([...first, assistant("reading", "call-1"), user("never mind")], request, state, { ...openHost, callHeld: true }))
      .toEqual({ kind: "reseed", reason: "history-diverged" });
  });

  test("the recorded ledger matches the next request including the streamed reply", () => {
    const first = [user("hi")];
    const reply = assistant("hello");
    const state = freshLedger(first, reply);
    expect(state.ledger?.entries).toHaveLength(2);
    expect(planRequest([...first, structuredClone(reply), user("next")], request, state, openHost).kind).toBe("resume");
  });
});

describe("replayBlocks", () => {
  test("replays history as labeled blocks and trailing input as plain content", () => {
    const blocks = replayBlocks([user("read a"), assistant("reading", "call-1"), toolResult("call-1"), assistant("done"), user("next")]);
    const texts = blocks.map(block => block.type === "text" ? block.text : `[${block.type}]`);
    expect(texts[0]).toContain("Continue from the new input after this checkpoint.");
    expect(texts).toContain("<tool_result id=\"call-1\" name=\"read\" error=false>");
    expect(texts).toContain("<tool_call id=\"call-1\" name=\"read\">{\"path\":\"a\"}</tool_call>");
    expect(texts.at(-2)).toBe("</conversation-checkpoint>");
    expect(texts.at(-1)).toBe("next");
  });

  test("ends with the last tool result when there is no trailing input", () => {
    const blocks = replayBlocks([user("read a"), assistant("reading", "call-1"), toolResult("call-1")]);
    const first = blocks[0];
    expect(first?.type === "text" && first.text.endsWith("Continue from the last tool result.")).toBe(true);
    expect(blocks.at(-1)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
  });

  test("a history of only input is sent as plain content", () => {
    expect(replayBlocks([user("hello")])).toEqual([{ type: "text", text: "hello" }]);
  });

  test("an image part with no data becomes the placeholder text, in history and in new input", () => {
    const noData = { role: "user", content: [{ type: "text", text: "see" }, { type: "image" }], timestamp: 1 } as unknown as UserMessage;
    const placeholder = { type: "text" as const, text: "[image attachment not forwarded to ACP]" };
    expect(replayBlocks([noData, assistant("ok"), user("next")])).toContainEqual(placeholder);
    expect(inputPromptBlocks([noData])).toEqual([{ type: "text", text: "see" }, placeholder]);
  });
});
