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
