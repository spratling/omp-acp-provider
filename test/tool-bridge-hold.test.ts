import { describe, expect, test } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai";
import { createHoldToolBridge, mcpToolContent, type HeldCall } from "../src/tool-bridge";

const tools = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } },
] as unknown as Tool[];

type Server = { url: string; headers: Record<string, string> };

function post(server: Server, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(server.url, {
    method: "POST",
    headers: { ...server.headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

/** Reads SSE `data:` messages until the stream ends. */
async function sseMessages(response: Response): Promise<{ messages: unknown[]; comments: number }> {
  const text = await response.text();
  const messages: unknown[] = [];
  let comments = 0;
  for (const block of text.split("\n\n")) {
    for (const line of block.split("\n")) {
      if (line.startsWith("data: ")) messages.push(JSON.parse(line.slice(6)));
      else if (line.startsWith(":")) comments += 1;
    }
  }
  return { messages, comments };
}

function callBody(id: number, name: string, args: unknown, progressToken?: string) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(progressToken ? { _meta: { progressToken } } : {}) } };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  if (!check()) throw new Error("condition not reached");
}

describe("hold-mode tool bridge", () => {
  test("lists tools and keeps a call open until respond", async () => {
    const received: HeldCall[] = [];
    const bridge = await createHoldToolBridge(tools, { onCall: call => received.push(call) });
    const server = bridge.mcpServerForHold();
    try {
      expect(server.type).toBe("http");
      const listed = await (await post(server, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json() as { result: { tools: { name: string }[] } };
      expect(listed.result.tools.map(tool => tool.name)).toEqual(["read", "bash"]);
      const pending = post(server, callBody(2, "read", { path: "a.txt" }));
      await waitFor(() => received.length === 1);
      expect(received[0]).toMatchObject({ mcpId: 2, name: "read", arguments: { path: "a.txt" }, open: true });
      let settled = false;
      void pending.then(() => { settled = true; });
      await Bun.sleep(30);
      expect(bridge.openCalls()).toHaveLength(1);
      received[0]!.respond({ content: mcpToolContent([{ type: "text", text: "file body" }, { type: "image", data: "AAAA", mimeType: "image/png" }]) });
      const { messages } = await sseMessages(await pending);
      expect(settled || messages.length > 0).toBe(true);
      expect(messages).toEqual([{ jsonrpc: "2.0", id: 2, result: { content: [
        { type: "text", text: "file body" }, { type: "image", data: "AAAA", mimeType: "image/png" },
      ] } }]);
      expect(received[0]!.open).toBe(false);
      expect(bridge.openCalls()).toHaveLength(0);
    } finally { await bridge.close(); }
  });

  test("sends progress notifications with a token and comments without one", async () => {
    const received: HeldCall[] = [];
    const bridge = await createHoldToolBridge(tools, { onCall: call => received.push(call), keepaliveMs: 10 });
    const server = bridge.mcpServerForHold();
    try {
      const withToken = post(server, callBody(1, "bash", { command: "make" }, "tok-1"));
      const withoutToken = post(server, callBody(2, "read", { path: "b" }));
      await waitFor(() => received.length === 2);
      await Bun.sleep(60);
      received[0]!.respond({ content: [{ type: "text", text: "built" }] });
      received[1]!.respond({ content: [{ type: "text", text: "read" }] });
      const first = await sseMessages(await withToken);
      const second = await sseMessages(await withoutToken);
      const progress = first.messages.filter(message => (message as { method?: string }).method === "notifications/progress");
      expect(progress.length).toBeGreaterThan(1);
      expect(progress[0]).toMatchObject({ params: { progressToken: "tok-1", progress: 1 } });
      expect(first.messages.at(-1)).toMatchObject({ id: 1, result: { content: [{ text: "built" }] } });
      expect(second.comments).toBeGreaterThan(1);
      expect(second.messages).toEqual([{ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "read" }] } }]);
    } finally { await bridge.close(); }
  });

  test("keeps several calls in arrival order", async () => {
    const received: HeldCall[] = [];
    const bridge = await createHoldToolBridge(tools, { onCall: call => received.push(call) });
    const server = bridge.mcpServerForHold();
    try {
      const first = post(server, callBody(1, "read", { path: "1" }));
      await waitFor(() => received.length === 1);
      const second = post(server, callBody(2, "read", { path: "2" }));
      await waitFor(() => received.length === 2);
      expect(bridge.openCalls().map(call => call.arguments.path)).toEqual(["1", "2"]);
      for (const call of received) call.respond({ content: [{ type: "text", text: String(call.arguments.path) }] });
      await Promise.all([first, second].map(async response => sseMessages(await response)));
    } finally { await bridge.close(); }
  });

  test("fail answers with an error result, and close fails open calls", async () => {
    const received: HeldCall[] = [];
    const bridge = await createHoldToolBridge(tools, { onCall: call => received.push(call) });
    const server = bridge.mcpServerForHold();
    const failed = post(server, callBody(1, "read", {}));
    const orphan = post(server, callBody(2, "read", {}));
    await waitFor(() => received.length === 2);
    received[0]!.fail("tool aborted");
    expect((await sseMessages(await failed)).messages).toEqual([
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "tool aborted" }], isError: true } },
    ]);
    await bridge.close();
    const closed = await sseMessages(await orphan);
    expect(closed.messages[0]).toMatchObject({ id: 2, result: { isError: true } });
  });

  test("reports a call the client dropped", async () => {
    const dropped: HeldCall[] = [];
    const received: HeldCall[] = [];
    const bridge = await createHoldToolBridge(tools, { onCall: call => received.push(call), onCallDropped: call => dropped.push(call) });
    const controller = new AbortController();
    try {
      const pending = post(bridge.mcpServerForHold(), callBody(1, "read", {}), controller.signal).catch(() => undefined);
      await waitFor(() => received.length === 1);
      controller.abort();
      await pending;
      await waitFor(() => dropped.length === 1);
      expect(received[0]!.open).toBe(false);
      expect(bridge.openCalls()).toHaveLength(0);
    } finally { await bridge.close(); }
  });

  test("rejects unknown tools, unauthenticated requests and batched calls", async () => {
    const bridge = await createHoldToolBridge(tools, { onCall: () => {} });
    const server = bridge.mcpServerForHold();
    try {
      expect(await (await post(server, callBody(1, "nope", {}))).json()).toMatchObject({ error: { code: -32602 } });
      expect((await post({ ...server, headers: {} }, callBody(1, "read", {}))).status).toBe(401);
      expect(await (await post(server, [callBody(1, "read", {})])).json()).toMatchObject([{ error: { code: -32600 } }]);
    } finally { await bridge.close(); }
  });

  test("passes a result of 100000 tokens through uncut", async () => {
    const received: HeldCall[] = [];
    const bridge = await createHoldToolBridge(tools, { onCall: call => received.push(call) });
    try {
      const pending = post(bridge.mcpServerForHold(), callBody(1, "read", {}));
      await waitFor(() => received.length === 1);
      const big = "token ".repeat(100_000) + "LAST LINE";
      received[0]!.respond({ content: [{ type: "text", text: big }] });
      const { messages } = await sseMessages(await pending);
      expect((messages[0] as { result: { content: { text: string }[] } }).result.content[0]!.text).toBe(big);
    } finally { await bridge.close(); }
  });
});
