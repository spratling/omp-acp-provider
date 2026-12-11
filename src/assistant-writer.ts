import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { createInitialAssistantMessage, finishStream } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

export type AssistantWriter = {
  /** The message the stream builds; callers may set its usage and error fields. */
  readonly message: AssistantMessage;
  /** Adds text or thinking, merged into the last block when it is of the same kind. */
  append(kind: "text" | "thinking", text: string): void;
  /** All text blocks joined. */
  text(): string;
  /** Adds one OMP tool call, with `id` or a new one, and sets the stop reason to `toolUse`. */
  toolCall(call: { name: string; arguments: Record<string, unknown> }, id?: string): void;
  /** Closes the last block and ends the stream with `done`. */
  finish(stopReason: "stop" | "length" | "toolUse"): void;
  /** Ends the stream with `error`. Set `errorMessage` and the other error fields first. */
  fail(aborted: boolean): void;
  /** Ends the stream if neither `finish` nor `fail` did. */
  end(): void;
};

/** Writes one OMP assistant message and its stream events from an ACP run. */
export function createAssistantWriter(model: { api: Api; provider: string; id: string },
  stream: AssistantMessageEventStream): AssistantWriter {
  const message = createInitialAssistantMessage(model.api, model.provider, model.id);
  const startTime = performance.now();
  let firstTokenTime: number | undefined;
  let closedIndex = -1;
  let ended = false;
  stream.push({ type: "start", partial: message });

  const closeLastBlock = () => {
    const index = message.content.length - 1;
    if (index <= closedIndex) return;
    const last = message.content[index];
    if (last?.type === "text") stream.push({ type: "text_end", contentIndex: index, content: last.text, partial: message });
    if (last?.type === "thinking") stream.push({ type: "thinking_end", contentIndex: index, content: last.thinking, partial: message });
    closedIndex = index;
  };

  return {
    message,
    append(kind, text) {
      if (!text || ended) return;
      firstTokenTime ??= performance.now();
      const previous = message.content.at(-1);
      if (previous?.type === kind && message.content.length - 1 > closedIndex) {
        if (previous.type === "text") previous.text += text;
        else if (previous.type === "thinking") previous.thinking += text;
      } else {
        closeLastBlock();
        const contentIndex = message.content.length;
        if (kind === "text") {
          message.content.push({ type: "text", text });
          stream.push({ type: "text_start", contentIndex, partial: message });
        } else {
          message.content.push({ type: "thinking", thinking: text });
          stream.push({ type: "thinking_start", contentIndex, partial: message });
        }
      }
      stream.push({ type: `${kind}_delta`, contentIndex: message.content.length - 1, delta: text, partial: message });
    },
    text() {
      return message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
    },
    toolCall(call, id = randomUUID()) {
      closeLastBlock();
      const toolCall: ToolCall = { type: "toolCall", id, name: call.name, arguments: call.arguments };
      const contentIndex = message.content.length;
      message.content.push(toolCall);
      stream.push({ type: "toolcall_start", contentIndex, partial: message });
      stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: message });
      stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      closedIndex = contentIndex;
      message.stopReason = "toolUse";
    },
    finish(stopReason) {
      if (ended) return;
      closeLastBlock();
      message.stopReason = stopReason;
      ended = true;
      finishStream(stream, message, stopReason, startTime, firstTokenTime);
    },
    fail(aborted) {
      if (ended) return;
      message.stopReason = aborted ? "aborted" : "error";
      ended = true;
      stream.push({ type: "error", reason: message.stopReason, error: message });
      stream.end(message);
    },
    end() {
      if (ended) return;
      ended = true;
      stream.end(message);
    },
  };
}
