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

/**
 * `process.env` without the agent's `unsetEnv` names, then the agent's own `env` on top. For Kiro, `KIRO_HOME` is the
 * resolved Kiro home, the same path the plugin writes its agent file under.
 */
export function agentEnvironment(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const inherited = { ...env };
  for (const name of agent.unsetEnv ?? []) delete inherited[name];
  return {
    ...inherited,
    ...agent.env,
    ...(agent.capabilities?.kiroAgentMode ? { KIRO_HOME: kiroHomeDirectory(agent, env) } : {}),
  };
}

/** The wrapper `withAcp` throws: `cause` is the original error, `stderrTail` the agent's last stderr. */
export class AgentRunError extends Error {
  constructor(message: string, cause: unknown, readonly stderrTail: string) {
    super(message, { cause });
    this.name = "AgentRunError";
  }
}

/**
 * Runs one ACP connection for one request or model discovery (the one-shot path), then stops the agent. The agent runs
 * detached, as the leader of its own process group, so stopping it also stops what it started (Claude Code and its MCP
 * servers under `claude-agent-acp`, for example). The final wait for its pipes to close is bounded, so a process that
 * left the group and holds one can't keep the request open.
 */
export async function withAcp(agent: AgentConfig, cwd: string, signal: AbortSignal | undefined,
  run: (connection: acp.ClientConnection["agent"], capabilities: NonNullable<acp.InitializeResponse["agentCapabilities"]>) => Promise<void>,
  permission: (params: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>,
  systemPrompt?: string,
): Promise<void> {
  const launch = prepareAgentLaunch(agent, systemPrompt);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(agent.command, launch.args, { cwd, env: agentEnvironment(agent), shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    launch.cleanup();
    throw error;
  }
  let stderrTail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", chunk => { stderrTail = (stderrTail + chunk).slice(-8192); });
  const { promise: spawned, resolve: markSpawned, reject: spawnFailed } = Promise.withResolvers<void>();
  const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
  const { promise: exited, resolve: markExited } = Promise.withResolvers<void>();
  let hasExited = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  child.once("spawn", () => {
    // Registered once it runs, so OMP's exit hook (a backstop) covers it; a spawn that fails registers nothing.
    if (child.pid !== undefined) {
      liveGroups.add(child.pid);
      installExitHandler();
    }
    markSpawned();
  });
  child.once("error", spawnFailed);
  child.once("close", markClosed);
  child.once("exit", () => {
    hasExited = true;
    clearTimeout(killTimer);
    // From here on, stopLeftoverGroup alone signals what is left of the group, until it releases it.
    if (child.pid !== undefined) stopLeftoverGroup(child.pid);
    markExited();
  });
  // Signals the agent's group while the agent runs and the group is registered, checked at each call (a timer's
  // included), so a released group id is never signaled. Errors are ignored: the group may be gone, or hold only
  // processes the plugin may not signal (EPERM), and neither may replace the request's result.
  const signalGroup = (name: NodeJS.Signals) => {
    if (hasExited) return;
    if (child.pid === undefined) {
      try { child.kill(name); } catch { /* not running */ }
      return;
    }
    if (!liveGroups.has(child.pid)) return;
    try { process.kill(-child.pid, name); } catch { /* gone, or not ours to signal */ }
  };
  const client = acp.client({ name: "omp-acp-provider" }).onRequest(acp.methods.client.session.requestPermission, ctx => permission(ctx.params));
  const abort = () => signalGroup("SIGTERM");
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
    // An agent that already exited (it crashed or quit) is left to stopLeftoverGroup.
    if (!hasExited) {
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), 1000);
      killTimer.unref?.();
    }
    // Wait for the pipes to close, but at most GROUP_GRACE_MS plus a second past the agent's exit: a process that
    // left the group can hold them open. Destroying our ends then lets `close` come.
    const delay = (ms: number) => new Promise<void>(resolveDelay => setTimeout(resolveDelay, ms).unref?.());
    let isClosed = false;
    void closed.then(() => { isClosed = true; });
    await Promise.race([closed, exited.then(() => delay(GROUP_GRACE_MS + 1000))]);
    if (!isClosed) {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      await Promise.race([closed, delay(1000)]);
    }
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
  /**
   * SIGTERM (to the group when detached), SIGKILL after `graceMs`, then waits for the exit. A detached group's other
   * processes get SIGTERM again, then SIGKILL after 1 s, once the agent has exited.
   */
  stop(graceMs?: number): Promise<void>;
};

const liveGroups = new Set<number>();
let exitHandlerInstalled = false;
/** A `stderr` log record keeps at most this many characters of its line; `truncatedChars` counts the rest. */
const MAX_STDERR_LINE_CHARS = 4000;
/** Once one process's `stderr` records take this many bytes of the log, one `stderr-truncated` record ends its logging. */
const MAX_LOGGED_STDERR_BYTES = 1_048_576;
/**
 * The bytes a log line adds around its fields' JSON: `{"time":"<24-character ISO time>","event":"stderr",` in place of
 * the fields' opening brace, and the newline.
 */
const STDERR_RECORD_WRAPPER_BYTES = 52;
/** How long a detached agent's remaining processes get after SIGTERM, once the agent itself has exited. */
const GROUP_GRACE_MS = 1000;

/**
 * Stops what is left of a detached agent's process group after the agent (its leader) exited: SIGTERM now, SIGKILL
 * after `GROUP_GRACE_MS`. The group stays in `liveGroups` until then, so OMP's exit still kills it. `stop()`'s own
 * SIGKILL ends with the leader, so this is what reaches a child that ignores SIGTERM or outlives an agent that crashed.
 */
function stopLeftoverGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    liveGroups.delete(pid); // The group is empty.
    return;
  }
  const timer = setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    liveGroups.delete(pid);
  }, GROUP_GRACE_MS);
  timer.unref?.();
}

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
  // The log gets one record per stderr line, bounded: the unfinished line keeps at most MAX_STDERR_LINE_CHARS and
  // counts what it drops, and logging stops once the records take MAX_LOGGED_STDERR_BYTES of the log. The 8 KB tail is
  // kept regardless.
  let stderrLine = "";
  let stderrDropped = 0;
  // Whether the line's last character so far, kept or dropped, is a CR: a CRLF ending is neither text nor dropped.
  let stderrEndsWithCr = false;
  let stderrLogged = 0;
  let stderrStopped = false;
  const endStderrLine = () => {
    const log = options.log;
    const crlf = stderrEndsWithCr;
    const text = crlf && stderrDropped === 0 ? stderrLine.slice(0, -1) : stderrLine;
    const dropped = crlf && stderrDropped > 0 ? stderrDropped - 1 : stderrDropped;
    stderrLine = "";
    stderrDropped = 0;
    stderrEndsWithCr = false;
    if (!log || stderrStopped || (!text && !dropped)) return;
    if (stderrLogged >= MAX_LOGGED_STDERR_BYTES) {
      stderrStopped = true;
      log.write("stderr-truncated", { limitBytes: MAX_LOGGED_STDERR_BYTES });
      return;
    }
    const fields = { text, ...(dropped ? { truncatedChars: dropped } : {}) };
    // What the record takes on disk, short lines and escaped control characters included.
    stderrLogged += Buffer.byteLength(JSON.stringify(fields)) + STDERR_RECORD_WRAPPER_BYTES;
    log.write("stderr", fields);
  };
  const addToStderrLine = (piece: string) => {
    const room = MAX_STDERR_LINE_CHARS - stderrLine.length;
    stderrLine += piece.slice(0, Math.max(0, room));
    stderrDropped += Math.max(0, piece.length - Math.max(0, room));
    if (piece) stderrEndsWithCr = piece.endsWith("\r");
  };
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-8192);
    if (!options.log || stderrStopped) return;
    for (let start = 0; ;) {
      const newline = chunk.indexOf("\n", start);
      addToStderrLine(newline < 0 ? chunk.slice(start) : chunk.slice(start, newline));
      if (newline < 0) break;
      endStderrLine();
      start = newline + 1;
    }
  });
  child.stderr?.on("end", endStderrLine);
  let hasExited = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolveExit => {
    child.once("exit", (code, signal) => {
      hasExited = true;
      if (detached && child.pid !== undefined) stopLeftoverGroup(child.pid);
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
