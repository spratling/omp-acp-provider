import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killLiveAgentGroups, liveAgentGroups, startAgent, withAcp } from "../src/agent-process";
import type { AgentConfig } from "../src/config";
import { openSessionLog } from "../src/session-log";

const dirs: string[] = [];

afterEach(() => {
  killLiveAgentGroups();
  // Whatever a failed test left: each leader's whole process group, and each child by its own pid (a leader that
  // isn't a group leader, or a child in its own session, escapes the group kill).
  for (const dir of dirs.splice(0)) {
    const leaderPidPath = join(dir, "leader.pid");
    if (existsSync(leaderPidPath)) {
      try { process.kill(-Number(readFileSync(leaderPidPath, "utf8")), "SIGKILL"); } catch { /* gone */ }
    }
    const childPidPath = join(dir, "child.pid");
    if (existsSync(childPidPath)) {
      try { process.kill(Number(readFileSync(childPidPath, "utf8")), "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Whether the process runs. A zombie counts as gone: the child outlives its leader, so PID 1 or a subreaper adopts it,
 * and one that doesn't reap (a container without an init) would leave it a zombie after it was killed.
 */
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return existsSync("/proc") ? false : true; // Gone since the kill, or no /proc to ask.
  }
};

/**
 * A leader that starts `childCommand` and writes the child's pid to `pidPath`. Then, by `mode`: exits at once; answers
 * `initialize` and exits 100 ms later; or answers `initialize` and stays. With `options.stderr`, the child holds the
 * leader's stderr; with `options.ownSession`, it starts its own session and so leaves the leader's process group; with
 * `options.ignoreTerm`, the leader ignores SIGTERM.
 */
function leader(childCommand: string, mode: "exit-at-once" | "exit-after-initialize" | "stay",
  options: { stderr?: boolean; ownSession?: boolean; ignoreTerm?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-acp-leader-"));
  dirs.push(dir);
  const pidPath = join(dir, "child.pid");
  const scriptPath = join(dir, "leader.ts");
  writeFileSync(scriptPath, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    writeFileSync(${JSON.stringify(join(dir, "leader.pid"))}, String(process.pid));
    const child = spawn("sh", ["-c", ${JSON.stringify(childCommand)}], {
      stdio: ${options.stderr ? `["ignore", "ignore", "inherit"]` : `"ignore"`}, detached: ${options.ownSession === true},
    });
    ${options.ignoreTerm ? `process.on("SIGTERM", () => {});` : ""}
    writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
    const mode = ${JSON.stringify(mode)};
    if (mode === "exit-at-once") process.exit(0);
    createInterface({ input: process.stdin }).on("line", line => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
        if (mode === "exit-after-initialize") setTimeout(() => process.exit(0), 100);
      }
    });
  `);
  const agent: AgentConfig = {
    id: "leader", name: "Leader", command: process.execPath, args: [scriptPath], env: {},
    contextWindow: 128_000, maxTokens: 16_384, modelOverrides: {},
  };
  const childPid = async () => {
    for (let attempt = 0; attempt < 200 && !existsSync(pidPath); attempt++) await Bun.sleep(10);
    return Number(readFileSync(pidPath, "utf8"));
  };
  return { agent, dir, childPid };
}

async function waitUntilGone(pid: number, withinMs: number): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline && (alive(pid) || liveAgentGroups().size > 0)) await Bun.sleep(20);
  expect(alive(pid)).toBe(false);
  expect(liveAgentGroups().size).toBe(0);
}

const onPermission = async () => ({ outcome: { outcome: "cancelled" as const } });

describe("detached agent process groups", () => {
  test("a leader that exits before initialize takes its child with it", async () => {
    const { agent, dir, childPid } = leader("sleep 60", "exit-at-once");
    const started = startAgent(agent, dir, { detached: true, onPermission }).then(() => "started", () => "rejected");
    const pid = await childPid();
    expect(await started).toBe("rejected");
    await waitUntilGone(pid, 2000);
  });

  test("an agent that exits on its own takes its child with it", async () => {
    const { agent, dir, childPid } = leader("sleep 60", "exit-after-initialize");
    const agentProcess = await startAgent(agent, dir, { detached: true, onPermission });
    const pid = await childPid();
    await agentProcess.exited;
    await waitUntilGone(pid, 2000);
  });

  test("stop() reaches a child that ignores SIGTERM, after the grace period", async () => {
    const { agent, dir, childPid } = leader(`trap "" TERM; sleep 60`, "stay");
    const agentProcess = await startAgent(agent, dir, { detached: true, onPermission });
    const pid = await childPid();
    expect(liveAgentGroups().has(agentProcess.pid!)).toBe(true);
    await agentProcess.stop();
    expect(alive(pid)).toBe(true);
    expect(liveAgentGroups().has(agentProcess.pid!)).toBe(true);
    await waitUntilGone(pid, 2500);
  });
});

/**
 * A detached leader that runs `writeStderr` (a script fragment), then answers `initialize` and stays, with a session
 * log in its directory. stderr arrives on its own pipe, so tests poll the log.
 */
function stderrLeader(writeStderr: string) {
  const dir = mkdtempSync(join(tmpdir(), "omp-acp-stderr-"));
  dirs.push(dir);
  const scriptPath = join(dir, "leader.ts");
  writeFileSync(scriptPath, `
    import { writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    writeFileSync(${JSON.stringify(join(dir, "leader.pid"))}, String(process.pid));
    ${writeStderr}
    createInterface({ input: process.stdin }).on("line", line => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
      }
    });
  `);
  const agent: AgentConfig = {
    id: "leader", name: "Leader", command: process.execPath, args: [scriptPath], env: {},
    contextWindow: 128_000, maxTokens: 16_384, modelOverrides: {},
  };
  const log = openSessionLog(dir, "session", "leader");
  const records = () => existsSync(log.path)
    ? readFileSync(log.path, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, any>)
    : [];
  const stderr = () => records().filter(entry => entry.event === "stderr");
  const waitFor = async (found: () => boolean, withinMs = 5000) => {
    const deadline = Date.now() + withinMs;
    while (!found() && Date.now() < deadline) await Bun.sleep(20);
    expect(found()).toBe(true);
  };
  const start = () => startAgent(agent, dir, { detached: true, onPermission, log });
  return { log, records, stderr, waitFor, start };
}

describe("stderr in the session log", () => {
  test("a 3 MB line is cut to 4,000 characters and marked; the next line is logged as usual", async () => {
    const leader = stderrLeader(`
      for (let i = 0; i < 6; i++) process.stderr.write("x".repeat(500_000));
      process.stderr.write("\\nsentinel\\n");
    `);
    const agentProcess = await leader.start();
    await leader.waitFor(() => leader.stderr().some(entry => entry.text === "sentinel"));
    const [cut, sentinel, ...rest] = leader.stderr();
    expect(cut!.text).toBe("x".repeat(4000));
    expect(cut!.truncatedChars).toBe(2_996_000);
    expect(sentinel).toMatchObject({ text: "sentinel" });
    expect(sentinel!.truncatedChars).toBeUndefined();
    expect(rest).toEqual([]);
    await agentProcess.stop();
  });

  test("a 10,000-character line is cut to 4,000 characters with truncatedChars 6,000", async () => {
    const leader = stderrLeader(`process.stderr.write("y".repeat(10_000) + "\\nsentinel\\n");`);
    const agentProcess = await leader.start();
    await leader.waitFor(() => leader.stderr().some(entry => entry.text === "sentinel"));
    expect(leader.stderr()[0]).toEqual(expect.objectContaining({ text: "y".repeat(4000), truncatedChars: 6000 }));
    await agentProcess.stop();
  });

  test("with CRLF endings, the CR is neither logged nor counted as cut", async () => {
    const leader = stderrLeader(`process.stderr.write("a".repeat(4000) + "\\r\\n" + "b".repeat(10_000) + "\\r\\nsentinel\\r\\n");`);
    const agentProcess = await leader.start();
    await leader.waitFor(() => leader.stderr().some(entry => entry.text === "sentinel"));
    const [exact, long, sentinel] = leader.stderr();
    expect(exact!.text).toBe("a".repeat(4000));
    expect(exact!.truncatedChars).toBeUndefined();
    expect(long).toEqual(expect.objectContaining({ text: "b".repeat(4000), truncatedChars: 6000 }));
    expect(sentinel!.truncatedChars).toBeUndefined();
    await agentProcess.stop();
  });

  for (const [name, written, expected] of [
    ["is logged as it is", `"last words"`, { text: "last words" }],
    ["is cut and marked", `"w".repeat(5000)`, { text: "w".repeat(4000), truncatedChars: 1000 }],
  ] as const) {
    test(`an unfinished last line ${name} when stderr ends`, async () => {
      const leader = stderrLeader(`process.stderr.write(${written});`);
      const agentProcess = await leader.start();
      await agentProcess.stop();
      await leader.waitFor(() => leader.stderr().length > 0);
      // Each record also carries its time and event name.
      expect(leader.stderr().map(({ text, truncatedChars }) => ({ text, ...(truncatedChars ? { truncatedChars } : {}) })))
        .toEqual([expected]);
    });
  }

  test("after 1 MiB of logged stderr, one stderr-truncated record ends the logging", async () => {
    const leader = stderrLeader(`
      const line = "z".repeat(1000) + "\\n";
      for (let i = 0; i < 2000; i++) process.stderr.write(line);
    `);
    const agentProcess = await leader.start();
    await leader.waitFor(() => leader.records().some(entry => entry.event === "stderr-truncated"));
    await agentProcess.stop();
    // Wait until nothing more reaches the log.
    let size = -1;
    while (statSync(leader.log.path).size !== size) {
      size = statSync(leader.log.path).size;
      await Bun.sleep(200);
    }
    const logged = leader.stderr().reduce((sum, entry) => sum + entry.text.length, 0);
    expect(logged).toBeLessThanOrEqual(1_048_576 + 4000);
    expect(leader.records().filter(entry => entry.event === "stderr-truncated")).toEqual([
      expect.objectContaining({ limitBytes: 1_048_576 }),
    ]);
    expect(size).toBeLessThan(1_500_000);
  });

  test("short lines count by their size in the log, so 200,000 of them stay near 1 MiB", async () => {
    const leader = stderrLeader(`process.stderr.write(".\\n".repeat(200_000));`);
    const agentProcess = await leader.start();
    await leader.waitFor(() => leader.records().some(entry => entry.event === "stderr-truncated"));
    await agentProcess.stop();
    let size = -1;
    while (statSync(leader.log.path).size !== size) {
      size = statSync(leader.log.path).size;
      await Bun.sleep(200);
    }
    expect(leader.records().filter(entry => entry.event === "stderr-truncated")).toHaveLength(1);
    expect(size).toBeGreaterThan(1_048_576);
    expect(size).toBeLessThan(1_100_000);
  });
});

describe("one-shot agents (withAcp)", () => {
  // `exec`, so the recorded pid is the sleep itself and afterEach can kill it if a test fails.
  const run = (agent: AgentConfig, during: (signal?: AbortSignal) => Promise<void> = async () => {}, signal?: AbortSignal) =>
    withAcp(agent, process.cwd(), signal, async () => during(signal), onPermission);

  test("what the agent started is stopped with it", async () => {
    const { agent, childPid } = leader("exec sleep 60", "stay");
    await run(agent);
    await waitUntilGone(await childPid(), 2500);
  });

  test("a child holding the agent's stderr doesn't keep the request open", async () => {
    const { agent, childPid } = leader("exec sleep 60", "stay", { stderr: true });
    const started = Date.now();
    await run(agent);
    expect(Date.now() - started).toBeLessThan(3000);
    await waitUntilGone(await childPid(), 2500);
  });

  test("an abort during the request stops the agent's group", async () => {
    const { agent, childPid } = leader("exec sleep 60", "stay");
    const controller = new AbortController();
    const done = run(agent, signal => new Promise<void>((_, reject) => {
      signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      setTimeout(() => controller.abort(), 100);
    }), controller.signal);
    await expect(done).rejects.toThrow();
    await waitUntilGone(await childPid(), 2500);
  });

  test("the agent's group is registered while the request runs", async () => {
    const { agent, dir } = leader("exec sleep 60", "stay");
    let during: number[] = [];
    await run(agent, async () => { during = [...liveAgentGroups()]; });
    expect(during).toEqual([Number(readFileSync(join(dir, "leader.pid"), "utf8"))]);
    const deadline = Date.now() + 2500;
    while (liveAgentGroups().size > 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(liveAgentGroups().size).toBe(0);
  });

  test("a child that left the group and holds stderr delays the request only by the bound", async () => {
    const { agent, childPid } = leader("exec sleep 60", "stay", { stderr: true, ownSession: true });
    const started = Date.now();
    await run(agent);
    // GROUP_GRACE_MS (1 s, not exported) plus the 1 s bound, with slack; about 2.1 s. Without destroying the pipes,
    // the 1 s fallback after it would make it about 3.1 s.
    expect(Date.now() - started).toBeLessThan(2700);
    const pid = await childPid();
    expect(alive(pid)).toBe(true); // Outside the group: only the bound helps; afterEach kills it.
  });

  test("an agent that ignores SIGTERM is killed, so the request still ends", async () => {
    const { agent, childPid } = leader("exec sleep 60", "stay", { ignoreTerm: true });
    const started = Date.now();
    await run(agent);
    expect(Date.now() - started).toBeLessThan(2500);
    await waitUntilGone(await childPid(), 2500);
  });

  test("an abort signals the whole group at once, before the request ends", async () => {
    const { agent, childPid } = leader("exec sleep 60", "stay", { ignoreTerm: true });
    const controller = new AbortController();
    let abortedAt = 0;
    let goneAfterAbort: boolean | undefined;
    // The request doesn't end for 1.5 s after the abort, so only the abort listener can have reached the child.
    await run(agent, async () => {
      const pid = await childPid();
      controller.abort();
      abortedAt = Date.now();
      while (Date.now() - abortedAt < 500 && alive(pid)) await Bun.sleep(20);
      goneAfterAbort = !alive(pid);
      await Bun.sleep(1000);
    }, controller.signal);
    expect(goneAfterAbort).toBe(true);
  });

  test("a command that doesn't exist fails and registers no group", async () => {
    const agent: AgentConfig = {
      id: "missing", name: "Missing", command: "/nonexistent/omp-acp-agent", args: [], env: {},
      contextWindow: 128_000, maxTokens: 16_384, modelOverrides: {},
    };
    await expect(run(agent)).rejects.toThrow();
    expect(liveAgentGroups().size).toBe(0);
  });
});
