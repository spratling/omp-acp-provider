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
