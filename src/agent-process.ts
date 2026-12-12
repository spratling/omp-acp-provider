import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { kiroHomeDirectory, type AgentConfig } from "./config";
import type { SessionLog } from "./session-log";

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
  return {
    ...inherited,
    ...(agent.capabilities?.kiroAgentMode ? { KIRO_HOME: kiroHomeDirectory(agent, env) } : {}),
    ...agent.env,
  };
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

/** The MCP server name of OMP's tool bridge, as agents see it. */
export const BRIDGE_SERVER_NAME = "omp-native-tools";

/** The prefix of a tool call title for the bridge's tools, as Claude Code names MCP tools. */
export const BRIDGE_TOOL_TITLE_PREFIX = `mcp__${BRIDGE_SERVER_NAME}__`;

/** Kiro's title for a call to the bridge, `@omp-native-tools/<tool>`. */
export const KIRO_BRIDGE_TITLE_PREFIX = `@${BRIDGE_SERVER_NAME}/`;

/** Whether a permission request is for one of OMP's bridged tools, in Claude Code's or Kiro's form. */
export function isBridgePermission(params: acp.RequestPermissionRequest): boolean {
  const title = params.toolCall.title ?? "";
  if (title.startsWith(BRIDGE_TOOL_TITLE_PREFIX) || title.startsWith(KIRO_BRIDGE_TITLE_PREFIX)) return true;
  const meta = (params.toolCall as { _meta?: { kiro?: { serverName?: unknown } } })._meta;
  return meta?.kiro?.serverName === BRIDGE_SERVER_NAME;
}

/**
 * The bridge-only permission policy: approve once a call to the bridge's tools, whose approvals
 * OMP handles itself; deny anything else.
 */
export function allowBridgePermission(params: acp.RequestPermissionRequest): { response: acp.RequestPermissionResponse; allowed: boolean } {
  if (isBridgePermission(params)) {
    const allow = params.options.find(option => option.kind === "allow_once");
    if (allow) return { response: { outcome: { outcome: "selected", optionId: allow.optionId } }, allowed: true };
  }
  const reject = params.options.find(option => option.kind === "reject_once");
  return {
    response: reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } },
    allowed: false,
  };
}

export type StartAgentOptions = {
  onPermission: (params: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;
  /** Stderr goes here, one `stderr` event per line, when given. */
  log?: SessionLog;
  /** Spawn the agent as the leader of its own process group, killed as a group. */
  detached?: boolean;
  /** Kills the process when aborted. */
  signal?: AbortSignal;
};

export type AgentProcess = {
  readonly pid: number | undefined;
  readonly connection: acp.ClientConnection;
  readonly agentCapabilities: acp.InitializeResponse["agentCapabilities"];
  /** The agent's name and version from `initialize`, when it sends them. */
  readonly agentInfo: acp.InitializeResponse["agentInfo"];
  /** Resolves when the process has exited. */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  /** Whether the process has exited. */
  readonly hasExited: boolean;
  /** The last 8 KB of stderr. */
  stderrTail(): string;
  /** SIGTERM (to the group when detached), SIGKILL after `graceMs`, then waits for the exit. */
  stop(graceMs?: number): Promise<void>;
};

const liveGroups = new Set<number>();
let exitHandlerInstalled = false;

/** Kills every live detached agent's process group. Runs on OMP's exit; synchronous. */
export function killLiveAgentGroups(): void {
  for (const pid of liveGroups) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
  liveGroups.clear();
}

/** The process groups of live detached agents. */
export function liveAgentGroups(): ReadonlySet<number> {
  return liveGroups;
}

function installExitHandler(): void {
  if (exitHandlerInstalled) return;
  exitHandlerInstalled = true;
  process.on("exit", killLiveAgentGroups);
}

/**
 * Starts an agent and connects ACP with a connection that outlives one callback, then runs
 * `initialize` and checks the protocol version. The persistent path's counterpart of `withAcp`.
 */
export async function startAgent(agent: AgentConfig, cwd: string, options: StartAgentOptions): Promise<AgentProcess> {
  const launch = prepareAgentLaunch(agent);
  const detached = options.detached === true;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(agent.command, launch.args, { cwd, env: agentEnvironment(agent), shell: false, detached, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    launch.cleanup();
    throw error;
  }
  let stderrTail = "";
  let stderrLine = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-8192);
    if (!options.log) return;
    stderrLine += chunk;
    const lines = stderrLine.split(/\r?\n/);
    stderrLine = lines.pop() ?? "";
    for (const line of lines) if (line) options.log.write("stderr", { text: line });
  });
  let hasExited = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolveExit => {
    child.once("exit", (code, signal) => {
      hasExited = true;
      if (child.pid !== undefined) liveGroups.delete(child.pid);
      launch.cleanup();
      resolveExit({ code, signal });
    });
  });
  const { promise: spawned, resolve: markSpawned, reject: spawnFailed } = Promise.withResolvers<void>();
  child.once("spawn", markSpawned);
  child.once("error", spawnFailed);
  const kill = (signal: NodeJS.Signals) => {
    if (hasExited) return;
    try {
      if (detached && child.pid !== undefined) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* already gone */ }
  };
  const stop = async (graceMs = 1000) => {
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), graceMs);
    timer.unref?.();
    await exited;
    clearTimeout(timer);
  };
  const abort = () => { void stop(); };
  options.signal?.addEventListener("abort", abort, { once: true });
  void exited.then(() => options.signal?.removeEventListener("abort", abort));
  try {
    await spawned;
  } catch (error) {
    launch.cleanup();
    options.signal?.removeEventListener("abort", abort);
    throw new AgentRunError(error instanceof Error ? error.message : String(error), error, stderrTail);
  }
  try {
    if (detached && child.pid !== undefined) {
      liveGroups.add(child.pid);
      installExitHandler();
    }
    const client = acp.client({ name: "omp-acp-provider" })
      .onRequest(acp.methods.client.session.requestPermission, ctx => options.onPermission(ctx.params));
    const input = Writable.toWeb(child.stdin!);
    const output = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
    const connection = client.connect(acp.ndJsonStream(input, output));
    const initialized = await Promise.race([
      connection.agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION }),
      exited.then(({ code, signal }) => { throw new Error(`ACP agent exited during initialize (code ${code}, signal ${signal})`); }),
    ]);
    if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`ACP protocol mismatch: expected ${acp.PROTOCOL_VERSION}, got ${initialized.protocolVersion}`);
    }
    return {
      pid: child.pid,
      connection,
      agentCapabilities: initialized.agentCapabilities ?? {},
      agentInfo: initialized.agentInfo ?? null,
      exited,
      get hasExited() { return hasExited; },
      stderrTail: () => stderrTail,
      stop,
    };
  } catch (error) {
    await stop();
    const detail = error instanceof Error ? error.message : String(error);
    throw new AgentRunError(detail, error, stderrTail);
  }
}
