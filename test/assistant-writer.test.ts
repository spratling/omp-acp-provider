import { describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantWriter } from "../src/assistant-writer";

const model = { api: "omp-acp-agent", provider: "acp-test", id: "test/m1" };

async function events(stream: ReturnType<typeof createAssistantMessageEventStream>): Promise<string[]> {
  const types: string[] = [];
  for await (const event of stream) types.push(event.type);
  return types;
}

describe("assistant writer", () => {
  test("merges deltas into blocks, closes them, and ends with a tool call", async () => {
    const stream = createAssistantMessageEventStream();
    const writer = createAssistantWriter(model, stream);
    const seen = events(stream);
    writer.append("thinking", "plan");
    writer.append("thinking", " more");
    writer.append("text", "Hello");
    writer.append("text", "");
    writer.append("text", " world");
    writer.toolCall({ name: "read", arguments: { path: "a" } });
    writer.finish("toolUse");
    writer.end();
    expect(await seen).toEqual([
      "start",
      "thinking_start", "thinking_delta", "thinking_delta", "thinking_end",
      "text_start", "text_delta", "text_delta", "text_end",
      "toolcall_start", "toolcall_delta", "toolcall_end",
      "done",
    ]);
    const message = await stream.result();
    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toMatchObject([
      { type: "thinking", thinking: "plan more" },
      { type: "text", text: "Hello world" },
      { type: "toolCall", name: "read", arguments: { path: "a" } },
    ]);
    expect(writer.text()).toBe("Hello world");
    expect(message).toMatchObject({ api: "omp-acp-agent", provider: "acp-test", model: "test/m1" });
  });

  test("fails with error or aborted and ignores later calls", async () => {
    for (const aborted of [false, true]) {
      const stream = createAssistantMessageEventStream();
      const writer = createAssistantWriter(model, stream);
      const seen = events(stream);
      writer.append("text", "partial");
      writer.message.errorMessage = "boom";
      writer.fail(aborted);
      writer.finish("stop");
      writer.end();
      expect(await seen).toEqual(["start", "text_start", "text_delta", "error"]);
      const message = await stream.result();
      expect(message.stopReason).toBe(aborted ? "aborted" : "error");
      expect(message.errorMessage).toBe("boom");
    }
  });
});
