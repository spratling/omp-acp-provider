import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentConfig } from "./config";

export function hasExplicitSystemPrompt(args: string[]): boolean {
  return args.some(argument => ["--system-prompt", "--system-prompt-file"].some(option =>
    argument === option || argument.startsWith(`${option}=`)));
}

export function shouldUseOmpSystemPrompt(agent: AgentConfig, systemPrompt: string): boolean {
  return agent.id === "codebuddy" && systemPrompt.trim().length > 0 && !hasExplicitSystemPrompt(agent.args);
}

export const CODEBUDDY_TOOL_POLICY_OPTIONS = ["--tools", "--allowedTools", "--disallowedTools"] as const;

export function hasExplicitToolPolicy(args: string[]): boolean {
  return args.some(argument => CODEBUDDY_TOOL_POLICY_OPTIONS.some(option =>
    argument === option || argument.startsWith(`${option}=`)));
}

export function prepareAgentLaunch(agent: AgentConfig, systemPrompt?: string): { args: string[]; cleanup: () => void } {
  const args = [...agent.args];
  if (agent.id === "codebuddy" && !hasExplicitToolPolicy(args)) args.push("--tools", "");
  if (!systemPrompt || !shouldUseOmpSystemPrompt(agent, systemPrompt)) return { args, cleanup: () => {} };
  const directory = mkdtempSync(join(tmpdir(), "omp-acp-provider-"));
  try {
    const promptPath = join(directory, "system-prompt.txt");
    writeFileSync(promptPath, systemPrompt, { encoding: "utf8", mode: 0o600, flag: "wx" });
    args.push("--system-prompt-file", promptPath);
    return { args, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function allowPermissionRequest(options: acp.RequestPermissionRequest["options"]): acp.RequestPermissionResponse {
  const choice = options.find(option => option.kind === "allow_once");
  return choice
    ? { outcome: { outcome: "selected", optionId: choice.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/** `process.env` without the agent's `unsetEnv` names, then the agent's own `env` on top. */
export function agentEnvironment(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const inherited = { ...env };
  for (const name of agent.unsetEnv ?? []) delete inherited[name];
  return { ...inherited, ...agent.env };
}

/** The wrapper `withAcp` throws: `cause` is the original error, `stderrTail` the agent's last stderr. */
export class AgentRunError extends Error {
  constructor(message: string, cause: unknown, readonly stderrTail: string) {
    super(message, { cause });
    this.name = "AgentRunError";
  }
}

export async function withAcp(agent: AgentConfig, cwd: string, signal: AbortSignal | undefined,
  run: (connection: acp.ClientConnection["agent"], capabilities: { mcpCapabilities?: { http?: boolean; sse?: boolean } }) => Promise<void>,
  permission: (params: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>,
  systemPrompt?: string,
): Promise<void> {
  const launch = prepareAgentLaunch(agent, systemPrompt);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(agent.command, launch.args, { cwd, env: agentEnvironment(agent), shell: false, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    launch.cleanup();
    throw error;
  }
  let stderrTail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", chunk => { stderrTail = (stderrTail + chunk).slice(-8192); });
  const { promise: spawned, resolve: markSpawned, reject: spawnFailed } = Promise.withResolvers<void>();
  const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
  child.once("spawn", markSpawned);
  child.once("error", spawnFailed);
  child.once("close", markClosed);
  const client = acp.client({ name: "omp-acp-provider" }).onRequest(acp.methods.client.session.requestPermission, ctx => permission(ctx.params));
  const abort = () => child.kill("SIGTERM");
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await spawned;
    const input = Writable.toWeb(child.stdin!);
    const output = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
    await client.connectWith(acp.ndJsonStream(input, output), async ctx => {
      const initialized = await ctx.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION }, { cancellationSignal: signal });
      if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error(`ACP protocol mismatch: expected ${acp.PROTOCOL_VERSION}, got ${initialized.protocolVersion}`);
      if (signal?.aborted) throw new Error("Request aborted");
      await run(ctx, initialized.agentCapabilities ?? {});
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const stderrSummary = stderrTail.split(/\r?\n/).slice(-5).join("\n").slice(-400);
    throw new AgentRunError(stderrSummary ? `${detail}\nACP stderr (last 5 lines, up to 400 chars):\n${stderrSummary}` : detail, error, stderrTail);
  } finally {
    signal?.removeEventListener("abort", abort);
    child.kill("SIGTERM");
    const killTimer = child.pid === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), 1000);
    killTimer?.unref();
    await closed;
    clearTimeout(killTimer);
    launch.cleanup();
  }
}
