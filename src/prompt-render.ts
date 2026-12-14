import type { SessionLog } from "./session-log";

export type PromptContext = { systemPrompt?: string | string[]; messages: unknown[] };

/** What an agent gets in place of an image it can't take, or an image part with no data. */
export const IMAGE_PLACEHOLDER = "[image attachment not forwarded to ACP]";

export const OMP_TOOL_POLICY = "For workspace and environment actions, prefer the MCP tools advertised by `omp-native-tools` over ACP client built-in tools. Make actual tool calls; never imitate them with XML, JSON, or text. If an OMP tool you need is unavailable, say so without claiming to have used it.";

export function promptInstructions(context: Pick<PromptContext, "systemPrompt">): string[] {
  const blocks = typeof context.systemPrompt === "string" ? [context.systemPrompt] : context.systemPrompt ?? [];
  return blocks.filter(text => text.trim().length > 0);
}

export function composeOmpSystemPrompt(context: PromptContext, useOmpTools: boolean): string {
  return [...(useOmpTools ? [OMP_TOOL_POLICY] : []), ...promptInstructions(context)].join("\n\n").trim();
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

/** One text or image part as prompt content; an image without data becomes the placeholder. Other parts give nothing. */
function partBlocks(part: { type: string; text?: string; data?: string; mimeType?: string }): PromptBlock[] {
  if (part.type === "text") return [{ type: "text", text: part.text ?? "" }];
  if (part.type !== "image") return [];
  return part.data && part.mimeType ? [{ type: "image", data: part.data, mimeType: part.mimeType }] : [{ type: "text", text: IMAGE_PLACEHOLDER }];
}

function inputContentBlocks(content: ReplayMessage["content"]): PromptBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.flatMap(partBlocks);
}

/**
 * The conversation as prompt content, for a reseed and for every one-shot request: earlier messages as labeled history blocks, then the trailing input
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
          if (part.type === "text" || part.type === "image") blocks.push(...partBlocks(part));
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

/**
 * A one-shot request's prompt: the OMP tool policy and system instructions in one text block, labeled as the plugin has
 * always sent them (left out when the agent gets the system prompt another way), then the conversation in the replay
 * format. The block ends with a blank line, for agents that join text blocks without a separator.
 */
export function oneShotPromptBlocks(context: PromptContext, useOmpTools = false, omitSystemInstructions = false): PromptBlock[] {
  const lines = omitSystemInstructions ? [] : [
    ...(useOmpTools ? [`[OMP tool policy]\n${OMP_TOOL_POLICY}`] : []),
    ...promptInstructions(context).map(text => `[System instructions]\n${text}`),
  ];
  const system: PromptBlock[] = lines.length > 0 ? [{ type: "text", text: `${lines.join("\n\n")}\n\n` }] : [];
  return [...system, ...replayBlocks(context.messages)];
}

/** True when some message has content to send: text, an image, thinking or a tool call. */
export function hasMessageContent(messages: readonly unknown[]): boolean {
  return messages.some(raw => {
    if (!raw || typeof raw !== "object") return false;
    const message = raw as { role?: string; content?: unknown };
    if (message.role === "system") return false;
    if (typeof message.content === "string") return message.content.trim().length > 0;
    if (!Array.isArray(message.content)) return false;
    return message.content.some((part: unknown) => {
      if (!part || typeof part !== "object") return false;
      const p = part as { type?: string; text?: string };
      return p.type === "text" ? (p.text ?? "").trim().length > 0 : p.type === "image" || p.type === "thinking" || p.type === "toolCall";
    });
  });
}

/**
 * Only an agent that reports `promptCapabilities.image` gets image blocks (ACP: clients must restrict prompt content to
 * the prompt capabilities). For any other agent each image becomes the placeholder text.
 */
export function gateImages(blocks: PromptBlock[], capabilities: { promptCapabilities?: { image?: boolean } | null } | undefined):
  { blocks: PromptBlock[]; images: number; forwarded: boolean } {
  const images = blocks.filter(block => block.type === "image").length;
  if (images === 0 || capabilities?.promptCapabilities?.image === true) return { blocks, images, forwarded: true };
  return {
    blocks: blocks.map(block => block.type === "image" ? { type: "text", text: IMAGE_PLACEHOLDER } : block),
    images, forwarded: false,
  };
}

/** The blocks to send, after `gateImages`, with an `images` log event when the prompt carries any. */
export function sendableBlocks(blocks: PromptBlock[], capabilities: Parameters<typeof gateImages>[1], log: SessionLog,
  details: { path: "one-shot" | "persistent"; model: string }): PromptBlock[] {
  const gated = gateImages(blocks, capabilities);
  if (gated.images > 0) log.write("images", { count: gated.images, path: details.path, model: details.model, forwarded: gated.forwarded });
  return gated.blocks;
}
