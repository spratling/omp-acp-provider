import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import type { Tool as OmpTool } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { isRecord } from "./config";

export type OmpToolRequest = { name: string; arguments: Record<string, unknown> };

export type OmpToolBridge = { mcpServer: acp.McpServer; close: () => Promise<void> };

export const MAX_TOOL_BRIDGE_REQUEST_BYTES = 1024 * 1024;

export function sendBridgeResponse(
  response: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): void {
  const responseHeaders: Record<string, string> = {
    "cache-control": "no-store",
    "connection": "close",
    "x-content-type-options": "nosniff",
    ...headers,
  };
  if (body !== undefined) responseHeaders["content-type"] = "application/json; charset=utf-8";
  response.writeHead(status, responseHeaders);
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export function bridgeRequestAuthorized(request: IncomingMessage, expected: Buffer, host: string, origin: string): boolean {
  const address = request.socket.remoteAddress;
  if (address !== "127.0.0.1" && address !== "::ffff:127.0.0.1") return false;
  if (request.headers.host !== host) return false;
  if (request.headers.origin !== undefined && request.headers.origin !== origin) return false;
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string") return false;
  const actual = Buffer.from(authorization);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function readBridgeRequestBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_TOOL_BRIDGE_REQUEST_BYTES) throw new RangeError("Tool request exceeds the size limit");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function mcpResponse(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

export function mcpError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function hasJsonRpcId(message: Record<string, unknown>): boolean {
  return Object.hasOwn(message, "id");
}

export async function createOmpToolBridge(
  tools: OmpTool[],
  onToolCall: (call: OmpToolRequest) => void,
  transport: "http" | "stdio" = "http",
): Promise<OmpToolBridge> {
  const advertisedTools = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toolWireSchema(tool),
  }));
  const toolsByName = new Map(advertisedTools.map(tool => [tool.name, tool]));
  if (toolsByName.size !== advertisedTools.length) throw new Error("OMP tool names must be unique for ACP bridging");

  const token = randomBytes(32).toString("hex");
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);
  let acceptedCall = false;
  let closed = false;
  let bridgeHost = "";
  let bridgeOrigin = "";
  const supportedMcpVersions = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
  const handleMcpMessage = async (raw: unknown): Promise<Record<string, unknown> | undefined> => {
    if (!isRecord(raw) || raw.jsonrpc !== "2.0") {
      return mcpError(isRecord(raw) && hasJsonRpcId(raw) ? raw.id : null, -32600, "Invalid JSON-RPC request");
    }
    if (typeof raw.method !== "string") {
      if (Object.hasOwn(raw, "result") || Object.hasOwn(raw, "error")) return undefined;
      return mcpError(hasJsonRpcId(raw) ? raw.id : null, -32600, "Invalid JSON-RPC request");
    }
    if (!hasJsonRpcId(raw)) return undefined;
    const id = raw.id;
    const params = isRecord(raw.params) ? raw.params : {};
    switch (raw.method) {
      case "initialize": {
        const requestedVersion = params.protocolVersion;
        const protocolVersion = typeof requestedVersion === "string" && supportedMcpVersions.has(requestedVersion)
          ? requestedVersion
          : "2025-03-26";
        return mcpResponse(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "omp-native-tools", version: "0.1.0" },
        });
      }
      case "notifications/initialized":
      case "ping":
        return mcpResponse(id, {});
      case "tools/list":
        return mcpResponse(id, { tools: advertisedTools });
      case "tools/call": {
        if (typeof params.name !== "string" || !params.name || !toolsByName.has(params.name)) {
          return mcpError(id, -32602, "Unknown OMP tool");
        }
        if (params.arguments !== undefined && !isRecord(params.arguments)) {
          return mcpError(id, -32602, "Tool arguments must be an object");
        }
        if (acceptedCall) return mcpError(id, -32002, "An OMP tool request is already pending");
        acceptedCall = true;
        try {
          onToolCall({ name: params.name, arguments: (params.arguments ?? {}) as Record<string, unknown> });
        } catch {
          acceptedCall = false;
          return mcpError(id, -32603, "OMP tool request failed");
        }
        return mcpResponse(id, {
          content: [{ type: "text", text: "Forwarded to OMP's native tool runner." }],
        });
      }
      default:
        return mcpError(id, -32601, "Method not found");
    }
  };
  const server = createServer({ maxHeaderSize: 8192 }, async (request, response) => {
    if (closed) {
      sendBridgeResponse(response, 410);
      return;
    }
    if (!bridgeRequestAuthorized(request, expectedAuthorization, bridgeHost, bridgeOrigin)) {
      sendBridgeResponse(response, 401);
      return;
    }
    if (transport === "http" && request.url === "/mcp" && request.method === "GET") {
      sendBridgeResponse(response, 405, undefined, { allow: "POST" });
      return;
    }
    if (transport === "http" && request.url === "/mcp" && request.method === "POST") {
      const acceptedTypes = new Set((request.headers.accept ?? "").split(",")
        .map(value => value.split(";", 1)[0]?.trim().toLowerCase()));
      if (!acceptedTypes.has("application/json") || !acceptedTypes.has("text/event-stream")) {
        sendBridgeResponse(response, 406);
        return;
      }
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        sendBridgeResponse(response, 415);
        return;
      }
      let body: unknown;
      try {
        body = await readBridgeRequestBody(request);
      } catch (error) {
        sendBridgeResponse(response, error instanceof RangeError ? 413 : 400);
        return;
      }
      const messages = Array.isArray(body) ? body : [body];
      if (messages.length === 0 || messages.length > 64) {
        sendBridgeResponse(response, 400);
        return;
      }
      const responses: Record<string, unknown>[] = [];
      for (const message of messages) {
        const result = await handleMcpMessage(message);
        if (result) responses.push(result);
      }
      if (responses.length === 0) sendBridgeResponse(response, 202);
      else sendBridgeResponse(response, 200, Array.isArray(body) ? responses : responses[0]);
      return;
    }
    if (transport === "stdio" && request.method === "GET" && request.url === "/tools") {
      sendBridgeResponse(response, 200, { tools: advertisedTools });
      return;
    }
    if (transport === "stdio" && request.method === "POST" && request.url === "/call") {
      if (acceptedCall) {
        sendBridgeResponse(response, 409, { accepted: false });
        return;
      }
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        sendBridgeResponse(response, 415, { accepted: false });
        return;
      }
      let body: unknown;
      try {
        body = await readBridgeRequestBody(request);
      } catch (error) {
        sendBridgeResponse(response, error instanceof RangeError ? 413 : 400, { accepted: false });
        return;
      }
      if (!isRecord(body) || typeof body.name !== "string" || !isRecord(body.arguments) || !toolsByName.has(body.name)) {
        sendBridgeResponse(response, 400, { accepted: false });
        return;
      }
      acceptedCall = true;
      onToolCall({ name: body.name, arguments: body.arguments });
      sendBridgeResponse(response, 202, { accepted: true });
      return;
    }
    sendBridgeResponse(response, 404);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    throw new Error("Could not determine the ACP tool bridge address");
  }
  const bridgeUrl = `http://127.0.0.1:${address.port}`;
  bridgeHost = `127.0.0.1:${address.port}`;
  bridgeOrigin = bridgeUrl;
  const mcpServer: acp.McpServer = transport === "http"
    ? {
        type: "http",
        name: "omp-native-tools",
        url: `${bridgeUrl}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      }
    : {
        name: "omp-native-tools",
        command: process.execPath,
        args: [fileURLToPath(new URL("../mcp-bridge.js", import.meta.url))],
        env: [
          { name: "OMP_ACP_TOOL_BRIDGE_URL", value: bridgeUrl },
          { name: "OMP_ACP_TOOL_BRIDGE_TOKEN", value: token },
        ],
      };

  return {
    mcpServer,
    close: async () => {
      if (closed) return;
      closed = true;
      const finished = new Promise<void>(resolveClose => server.close(() => resolveClose()));
      server.closeAllConnections?.();
      await finished;
    },
  };
}

/** Content of an MCP tool result: OMP's tool result content, mapped to MCP. */
export type McpToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A `tools/call` the hold-mode bridge keeps open until the host answers it. */
export type HeldCall = {
  readonly mcpId: unknown;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  /** `Date.now()` when the bridge received the call. */
  readonly receivedAt: number;
  /** Whether the client sent a progress token, so keepalives are progress notifications, not comments. */
  readonly progressToken: boolean;
  /** Whether the call is still open: not answered, failed, or dropped by the client. */
  readonly open: boolean;
  /** Answers the call with a tool result and closes its stream. */
  respond(result: { content: McpToolContent[]; isError?: boolean }): void;
  /** Answers the call with an error result and closes its stream. */
  fail(message: string): void;
};

export type HoldToolBridgeOptions = {
  /** Called once per new call, in arrival order. */
  onCall: (call: HeldCall) => void;
  /** Called when the client closes a call's connection before it was answered. */
  onCallDropped?: (call: HeldCall) => void;
  /** How often an open call's stream gets a keepalive. Default 30 seconds. */
  keepaliveMs?: number;
  /** Clock for `receivedAt`. Default `Date.now`. */
  now?: () => number;
};

export type HoldToolBridge = {
  /** The entry for `_meta.claudeCode.options.mcpServers["omp-native-tools"]`. */
  mcpServerForHold(): { type: "http"; url: string; headers: Record<string, string> };
  /** The same server as an ACP `session/new` `mcpServers` entry, the list form Kiro reads. */
  mcpServerForAcp(): acp.McpServer;
  /** Calls that are still open, in arrival order. */
  openCalls(): HeldCall[];
  /** Fails every open call with `message`. */
  failAll(message: string): void;
  /** Fails open calls and stops the server. */
  close(): Promise<void>;
};

/** OMP tool result content mapped to MCP content: text and images; anything else is dropped. */
export function mcpToolContent(content: readonly unknown[] | string): McpToolContent[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  const mapped: McpToolContent[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") mapped.push({ type: "text", text: part.text });
    else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
      mapped.push({ type: "image", data: part.data, mimeType: part.mimeType });
    }
  }
  return mapped;
}

/**
 * An HTTP MCP server for OMP's tools that holds each `tools/call` open, as an SSE stream, until the
 * host answers it with OMP's tool result. While a call is open, the stream gets a keepalive every
 * `keepaliveMs`: an MCP progress notification when the call carried a progress token, otherwise an
 * SSE comment. Used by the persistent path only.
 *
 * Built on `Bun.serve`, not `node:http`: Bun's `node:http` server doesn't report a client that went
 * away once the request body was read, and a held call must notice that.
 */
export async function createHoldToolBridge(tools: OmpTool[], options: HoldToolBridgeOptions): Promise<HoldToolBridge> {
  const advertisedTools = tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: toolWireSchema(tool) }));
  const toolsByName = new Map(advertisedTools.map(tool => [tool.name, tool]));
  if (toolsByName.size !== advertisedTools.length) throw new Error("OMP tool names must be unique for ACP bridging");
  const keepaliveMs = options.keepaliveMs ?? 30_000;
  const now = options.now ?? Date.now;
  const token = randomBytes(32).toString("hex");
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);
  const supportedMcpVersions = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
  const encoder = new TextEncoder();
  const calls: HeldCall[] = [];
  let closed = false;
  let bridgeHost = "";
  let bridgeOrigin = "";

  const plain = (status: number, body?: unknown, headers: Record<string, string> = {}) => new Response(
    body === undefined ? null : JSON.stringify(body),
    { status, headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(body === undefined ? {} : { "content-type": "application/json; charset=utf-8" }),
      ...headers,
    } },
  );

  const handleRequest = (raw: unknown): Record<string, unknown> | undefined => {
    if (!isRecord(raw) || raw.jsonrpc !== "2.0") {
      return mcpError(isRecord(raw) && hasJsonRpcId(raw) ? raw.id : null, -32600, "Invalid JSON-RPC request");
    }
    if (typeof raw.method !== "string") {
      if (Object.hasOwn(raw, "result") || Object.hasOwn(raw, "error")) return undefined;
      return mcpError(hasJsonRpcId(raw) ? raw.id : null, -32600, "Invalid JSON-RPC request");
    }
    if (!hasJsonRpcId(raw)) return undefined;
    const params = isRecord(raw.params) ? raw.params : {};
    switch (raw.method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion = typeof requested === "string" && supportedMcpVersions.has(requested) ? requested : "2025-03-26";
        return mcpResponse(raw.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "omp-native-tools", version: "0.1.0" },
        });
      }
      case "ping":
        return mcpResponse(raw.id, {});
      case "tools/list":
        return mcpResponse(raw.id, { tools: advertisedTools });
      case "tools/call":
        return mcpError(raw.id, -32600, "A tools/call must be sent on its own, not in a batch");
      default:
        return mcpError(raw.id, -32601, "Method not found");
    }
  };

  const holdCall = (request: Request, raw: Record<string, unknown>): Response => {
    const params = isRecord(raw.params) ? raw.params : {};
    if (typeof params.name !== "string" || !toolsByName.has(params.name)) return plain(200, mcpError(raw.id, -32602, "Unknown OMP tool"));
    if (params.arguments !== undefined && !isRecord(params.arguments)) {
      return plain(200, mcpError(raw.id, -32602, "Tool arguments must be an object"));
    }
    const meta = isRecord(params._meta) ? params._meta : {};
    const progressToken = typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : undefined;
    let open = true;
    let progress = 0;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    const write = (text: string) => {
      try { controller.enqueue(encoder.encode(text)); } catch { /* the stream already ended */ }
    };
    const settle = () => {
      open = false;
      if (keepalive) clearInterval(keepalive);
      const index = calls.indexOf(call);
      if (index >= 0) calls.splice(index, 1);
    };
    const finish = (message: Record<string, unknown>) => {
      if (!open) return;
      settle();
      write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      try { controller.close(); } catch { /* already closed */ }
    };
    const dropped = () => {
      if (!open) return;
      settle();
      if (!closed) options.onCallDropped?.(call);
    };
    const call: HeldCall = {
      mcpId: raw.id,
      name: params.name,
      arguments: (params.arguments ?? {}) as Record<string, unknown>,
      receivedAt: now(),
      progressToken: progressToken !== undefined,
      get open() { return open; },
      respond(result) {
        finish(mcpResponse(raw.id, { content: result.content, ...(result.isError ? { isError: true } : {}) }));
      },
      fail(message) {
        finish(mcpResponse(raw.id, { content: [{ type: "text", text: message }], isError: true }));
      },
    };
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
        keepalive = setInterval(() => {
          if (!open) return;
          if (progressToken === undefined) write(": keepalive\n\n");
          else {
            progress += 1;
            write(`event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress },
            })}\n\n`);
          }
        }, keepaliveMs);
        keepalive.unref?.();
      },
      cancel: dropped,
    });
    request.signal.addEventListener("abort", dropped, { once: true });
    calls.push(call);
    queueMicrotask(() => options.onCall(call));
    return new Response(body, { status: 200, headers: {
      "cache-control": "no-store",
      "content-type": "text/event-stream; charset=utf-8",
      "x-content-type-options": "nosniff",
    } });
  };

  const authorized = (request: Request, address: string | undefined): boolean => {
    if (address !== "127.0.0.1" && address !== "::ffff:127.0.0.1") return false;
    if (request.headers.get("host") !== bridgeHost) return false;
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== bridgeOrigin) return false;
    const authorization = request.headers.get("authorization");
    if (authorization === null) return false;
    const actual = Buffer.from(authorization);
    return actual.length === expectedAuthorization.length && timingSafeEqual(actual, expectedAuthorization);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: MAX_TOOL_BRIDGE_REQUEST_BYTES,
    async fetch(request, bunServer) {
      if (closed) return plain(410);
      if (!authorized(request, bunServer.requestIP(request)?.address)) return plain(401);
      if (new URL(request.url).pathname !== "/mcp") return plain(404);
      if (request.method === "GET") return plain(405, undefined, { allow: "POST" });
      if (request.method !== "POST") return plain(404);
      const acceptedTypes = new Set((request.headers.get("accept") ?? "").split(",").map(value => value.split(";", 1)[0]?.trim().toLowerCase()));
      if (!acceptedTypes.has("application/json") || !acceptedTypes.has("text/event-stream")) return plain(406);
      if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return plain(415);
      let body: unknown;
      try {
        const text = await request.text();
        if (Buffer.byteLength(text) > MAX_TOOL_BRIDGE_REQUEST_BYTES) return plain(413);
        body = JSON.parse(text);
      } catch {
        return plain(400);
      }
      if (isRecord(body) && body.method === "tools/call" && hasJsonRpcId(body) && body.jsonrpc === "2.0") return holdCall(request, body);
      const messages = Array.isArray(body) ? body : [body];
      if (messages.length === 0 || messages.length > 64) return plain(400);
      const responses = messages.map(handleRequest).filter((value): value is Record<string, unknown> => value !== undefined);
      if (responses.length === 0) return plain(202);
      return plain(200, Array.isArray(body) ? responses : responses[0]);
    },
  });
  bridgeHost = `127.0.0.1:${server.port}`;
  bridgeOrigin = `http://${bridgeHost}`;

  const failAll = (message: string) => {
    for (const call of [...calls]) call.fail(message);
  };
  return {
    mcpServerForHold: () => ({ type: "http", url: `${bridgeOrigin}/mcp`, headers: { Authorization: `Bearer ${token}` } }),
    mcpServerForAcp: () => ({
      type: "http", name: "omp-native-tools", url: `${bridgeOrigin}/mcp`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    }),
    openCalls: () => [...calls],
    failAll,
    close: async () => {
      if (closed) return;
      failAll("The OMP tool bridge closed before the tool finished.");
      closed = true;
      // Let the failure results reach the client before connections close.
      await Bun.sleep(10);
      await server.stop(true);
    },
  };
}
