export type PromptContext = { systemPrompt?: string | string[]; messages: unknown[] };

export const OMP_TOOL_POLICY = "For workspace and environment actions, prefer the MCP tools advertised by `omp-native-tools` over ACP client built-in tools. Make actual tool calls; never imitate them with XML, JSON, or text. If an OMP tool you need is unavailable, say so without claiming to have used it.";

export function promptInstructions(context: Pick<PromptContext, "systemPrompt">): string[] {
  const blocks = typeof context.systemPrompt === "string" ? [context.systemPrompt] : context.systemPrompt ?? [];
  return blocks.filter(text => text.trim().length > 0);
}

export function composeOmpSystemPrompt(context: PromptContext, useOmpTools: boolean): string {
  return [...(useOmpTools ? [OMP_TOOL_POLICY] : []), ...promptInstructions(context)].join("\n\n").trim();
}

export function flattenPrompt(context: PromptContext, useOmpTools = false, omitSystemInstructions = false): string {
  const lines = omitSystemInstructions ? [] : useOmpTools ? [`[OMP tool policy]\n${OMP_TOOL_POLICY}`] : [];
  if (!omitSystemInstructions) lines.push(...promptInstructions(context).map(text => `[System instructions]\n${text}`));
  for (const raw of context.messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as { role?: string; content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean };
    if (message.role === "system") continue;
    const role = message.role === "assistant" ? "Assistant" : message.role === "toolResult" ? `Tool result ${message.toolName ?? ""}` : "User";
    const content = typeof message.content === "string" ? message.content : Array.isArray(message.content)
      ? message.content.map((part: unknown) => {
        if (!part || typeof part !== "object") return "";
        const p = part as { type?: string; text?: string; name?: string; arguments?: unknown };
        if (p.type === "text") return p.text ?? "";
        if (p.type === "image") return "[image attachment not forwarded to ACP]";
        if (p.type === "toolCall") return `[OMP tool call ${p.name ?? "unknown"}]\n${JSON.stringify(p.arguments ?? {})}`;
        return "";
      }).filter(Boolean).join("\n") : "";
    if (content) lines.push(`[${role}]\n${content}`);
  }
  return lines.join("\n\n").trim();
}

export function toolNotice(update: { sessionUpdate?: string; title?: string | null; status?: string | null }): string {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return "";
  if (update.sessionUpdate === "tool_call") return `\n\n⚙ ${update.title ?? "ACP tool"} (${update.status ?? "pending"})\n`;
  if (update.status === "completed" || update.status === "failed") return `\n${update.status === "completed" ? "✓" : "✗"} ${update.title ?? "ACP tool"}\n`;
  return "";
}

/** An ACP prompt content block, as `session/prompt` takes it. */
export type PromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** OMP message shapes `replayBlocks` reads. */
type ReplayMessage = {
  role: string;
  content: string | readonly { type: string; text?: string; data?: string; mimeType?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
};

// The header and footer of antigravity-cli's transcript.md. pi-ai's exports can't load the template file.
const REPLAY_HEADER = "<conversation-checkpoint>\nThe following labelled messages replay the earlier conversation, "
  + "including its images and tool results. They are history, not requests to repeat completed tool calls. ";
const REPLAY_FOOTER = "</conversation-checkpoint>";

function isInput(message: ReplayMessage): boolean {
  return message.role === "user" || message.role === "developer";
}

function inputContentBlocks(content: ReplayMessage["content"]): PromptBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.flatMap((part): PromptBlock[] => {
    if (part.type === "text") return [{ type: "text", text: part.text ?? "" }];
    if (part.type === "image" && part.data && part.mimeType) return [{ type: "image", data: part.data, mimeType: part.mimeType }];
    return [];
  });
}

/**
 * The prompt for a reseed: earlier messages as labeled history blocks, then the trailing input
 * messages as plain content, in antigravity-cli's format. With no trailing input (the history ends
 * with a tool result), the header asks Claude to continue from the last tool result. No size cap:
 * OMP's compaction keeps the history within the model's context.
 */
export function replayBlocks(messages: readonly unknown[]): PromptBlock[] {
  const replay = messages.filter((message): message is ReplayMessage =>
    typeof message === "object" && message !== null && typeof (message as ReplayMessage).role === "string"
    && (message as ReplayMessage).role !== "system");
  let split = replay.length;
  while (split > 0 && isInput(replay[split - 1]!)) split--;
  const blocks: PromptBlock[] = [];
  if (split > 0) {
    const ending = split === replay.length ? "Continue from the last tool result." : "Continue from the new input after this checkpoint.";
    blocks.push({ type: "text", text: REPLAY_HEADER + ending });
    for (const message of replay.slice(0, split)) {
      const tag = message.role === "toolResult" ? "tool_result" : message.role;
      const attrs = message.role === "toolResult"
        ? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError === true}`
        : "";
      blocks.push({ type: "text", text: `<${tag}${attrs}>` });
      if (typeof message.content === "string") blocks.push({ type: "text", text: message.content });
      else {
        for (const part of message.content) {
          if (part.type === "text") blocks.push({ type: "text", text: part.text ?? "" });
          else if (part.type === "image" && part.data && part.mimeType) blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
          else if (part.type === "thinking") blocks.push({ type: "text", text: `<thinking>${part.thinking ?? ""}</thinking>` });
          else if (part.type === "toolCall") {
            blocks.push({ type: "text", text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${JSON.stringify(part.arguments ?? {})}</tool_call>` });
          }
        }
      }
      blocks.push({ type: "text", text: `</${tag}>` });
    }
    blocks.push({ type: "text", text: REPLAY_FOOTER });
  }
  for (const message of replay.slice(split)) blocks.push(...inputContentBlocks(message.content));
  return blocks;
}

/** A resume's new input messages as prompt content. */
export function inputPromptBlocks(messages: readonly unknown[]): PromptBlock[] {
  return messages.flatMap(message => inputContentBlocks((message as ReplayMessage).content));
}
