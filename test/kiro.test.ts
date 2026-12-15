import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Flag, is } from "@oh-my-pi/pi-ai/error";
import { kiroHomeDirectory, kiroHomeRejection, type AgentConfig } from "../src/config";
import { agentEnvironment } from "../src/agent-process";
import { profileFor } from "../src/agent-profile";
import {
  applyKiroLimit, classifyKiroFailure, ensureKiroAgentFile, kiroAgentDefinition, isKiroCompaction, kiroContextPercent, kiroSessionCredits,
  kiroModeOption, kiroProfile, lockKiroMode, ModeLockError, readAgentVersion, removeLegacyKiroAgentFile, resetAgentVersionCache, resetLegacyCheck,
} from "../src/kiro";

describe("the Kiro agent file", () => {
  const withDir = (run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "kiro-agents-"));
    try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const path = (dir: string) => join(dir, "omp-acp-provider.json");

  test("is written when missing, then left alone", () => withDir(dir => {
    expect(ensureKiroAgentFile(dir).written).toBe(true);
    expect(JSON.parse(readFileSync(path(dir), "utf8"))).toEqual(kiroAgentDefinition());
    expect(ensureKiroAgentFile(dir).written).toBe(false);
    expect(readdirSync(dir)).toEqual(["omp-acp-provider.json"]);
  }));

  test("Kiro's own additions don't cause a rewrite", () => withDir(dir => {
    const upgraded = { ...kiroAgentDefinition(), permissions: { rules: [{ capability: "fs_read", effect: "allow" }] }, kiroUpgrade: { fingerprint: "x" } };
    writeFileSync(path(dir), JSON.stringify(upgraded));
    expect(ensureKiroAgentFile(dir).written).toBe(false);
  }));

  test("a changed field is restored, keeping Kiro's additions", () => withDir(dir => {
    writeFileSync(path(dir), JSON.stringify({ ...kiroAgentDefinition(), tools: ["*"], kiroUpgrade: { fingerprint: "x" } }));
    expect(ensureKiroAgentFile(dir).written).toBe(true);
    const file = JSON.parse(readFileSync(path(dir), "utf8"));
    expect(file.tools).toEqual(["@omp-native-tools"]);
    expect(file.kiroUpgrade).toEqual({ fingerprint: "x" });
  }));

  test("an unreadable file is replaced", () => withDir(dir => {
    writeFileSync(path(dir), "{ not json");
    expect(ensureKiroAgentFile(dir).written).toBe(true);
    expect(JSON.parse(readFileSync(path(dir), "utf8"))).toEqual(kiroAgentDefinition());
  }));
});

describe("Kiro's mode option", () => {
  test("is found only when it offers the plugin's agent, in flat or grouped options", () => {
    const flat = { id: "mode", type: "select", options: [{ value: "vibe" }, { value: "omp-acp-provider" }] };
    const grouped = { id: "mode", type: "select", options: [{ group: "g", name: "Agents", options: [{ value: "omp-acp-provider" }] }] };
    expect(kiroModeOption([flat])?.id).toBe("mode");
    expect(kiroModeOption([grouped])?.id).toBe("mode");
    expect(kiroModeOption([{ id: "mode", type: "select", options: [{ value: "vibe" }] }])).toBeUndefined();
    expect(kiroModeOption(undefined)).toBeUndefined();
  });
});

describe("the Kiro mode lock", () => {
  const offered = (...values: string[]) => [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: values[0],
    options: values.map(value => ({ name: value, value })) }] as never;
  const readback = (value: string | undefined) => async () => ({ configOptions: value === undefined ? [] : offered(value) });
  const run = async (options: never, setMode: () => Promise<unknown>) => {
    const events: [string, Record<string, unknown>][] = [];
    const sets: string[] = [];
    let error: unknown;
    try {
      await lockKiroMode(options, async (configId, value) => { sets.push(`${configId}=${value}`); return setMode() as never; },
        (event, data) => events.push([event, data]), "/kiro-home/agents/omp-acp-provider.json");
    } catch (caught) { error = caught; }
    return { events, sets, error };
  };

  test("passes when the response reads back the agent", async () => {
    const { events, sets, error } = await run(offered("vibe", "omp-acp-provider"), readback("omp-acp-provider"));
    expect(error).toBeUndefined();
    expect(sets).toEqual(["mode=omp-acp-provider"]);
    expect(events).toEqual([]);
  });

  test("fails without selecting when the agent isn't offered", async () => {
    const { events, sets, error } = await run(offered("vibe"), readback("vibe"));
    expect(error).toBeInstanceOf(ModeLockError);
    expect(sets).toEqual([]);
    expect(events).toEqual([["mode-not-locked", { modes: ["vibe"] }]]);
  });

  test("fails when the response reads back another mode", async () => {
    const { events, error } = await run(offered("vibe", "omp-acp-provider"), readback("vibe"));
    expect(error).toBeInstanceOf(ModeLockError);
    expect((error as ModeLockError).readback).toBe("vibe");
    expect((error as ModeLockError).message).toEndWith("Check /kiro-home/agents/omp-acp-provider.json.");
    expect(events).toEqual([["mode-not-locked", { modes: ["vibe", "omp-acp-provider"], readback: "vibe" }]]);
  });

  test("fails when the response carries no mode", async () => {
    const { events, error } = await run(offered("vibe", "omp-acp-provider"), async () => null);
    expect(error).toBeInstanceOf(ModeLockError);
    expect(events).toEqual([["mode-not-locked", { modes: ["vibe", "omp-acp-provider"], readback: null }]]);
  });

  test("fails when no options are offered at all", async () => {
    const { events, error } = await run(undefined as never, readback("omp-acp-provider"));
    expect(error).toBeInstanceOf(ModeLockError);
    expect(events).toEqual([["mode-not-locked", { modes: [] }]]);
  });
});

describe("Kiro usage limits", () => {
  const error = (errorType: string, message: string) => ({ code: -32000, message, data: { errorType } });

  test("recognizes the usage and overage limits by error type", () => {
    expect(classifyKiroFailure(error("UsageLimitReachedError", "You've reached your weekly usage limit. Please return next week to continue building.")))
      .toMatchObject({ kind: "usage-limit", period: "weekly" });
    expect(classifyKiroFailure(error("UsageLimitReachedError", "You've reached your usage limit. Thanks for using Kiro - please return soon to continue building.")))
      .toMatchObject({ kind: "usage-limit", period: "unknown" });
    expect(classifyKiroFailure(error("OverageLimitReachedError", "You've reached your overage limit."))).toMatchObject({ kind: "usage-limit", period: "overage" });
  });

  test("leaves the credit-rate throttle and other errors to OMP", () => {
    expect(classifyKiroFailure(error("ClientThrottleError", "You're using credits faster than your rate limit allows. Please wait 30 seconds before trying again.")).kind).toBe("other");
    expect(classifyKiroFailure({ message: "You've reached your monthly usage limit." }).kind).toBe("other");
    expect(classifyKiroFailure("boom").kind).toBe("other");
  });

  test("sets the fields OMP classifies as a usage limit", () => {
    const message: Record<string, unknown> = { errorMessage: "x" };
    const verdict = classifyKiroFailure(error("UsageLimitReachedError", "You've reached your daily usage limit. Please return tomorrow to continue building."));
    expect(applyKiroLimit(message, verdict)).toBe("Kiro usage limit reached (daily limit). You've reached your daily usage limit. Please return tomorrow to continue building.");
    expect(message.errorStatus).toBe(429);
    expect(is(message.errorId as number, Flag.UsageLimit)).toBe(true);
    expect(applyKiroLimit({}, { kind: "other" })).toBeUndefined();
  });
});

describe("Kiro's persistent-session profile", () => {
  const call = (fields: Record<string, unknown>) => ({ toolCallId: "t", title: "", ...fields }) as never;

  test("recognizes bridged calls by title, server name or the deferred tool's load id", () => {
    expect(kiroProfile.isBridgeCall(call({ title: "@omp-native-tools/read" }))).toBe(true);
    expect(kiroProfile.isBridgeCall(call({ title: "Reading", _meta: { kiro: { serverName: "omp-native-tools" } } }))).toBe(true);
    expect(kiroProfile.isBridgeCall(call({ title: "Tool Load", rawInput: { id: "tool::omp-native-tools::tool_77" } }))).toBe(true);
    expect(kiroProfile.isBridgeCall(call({ title: "shell" }))).toBe(false);
    expect(kiroProfile.isBridgeCall(call({ title: "Tool Load", rawInput: { id: "tool::other-server::x" } }))).toBe(false);
    expect(kiroProfile.isBridgeCall(call({ title: "@other/read", _meta: { kiro: { serverName: "other" } } }))).toBe(false);
  });

  test("reads the context percentage from either place Kiro puts it", () => {
    expect(kiroContextPercent({ _meta: { kiro: { contextUsage: { usagePercentage: 12.5 } } } })).toBe(12.5);
    expect(kiroContextPercent({ _meta: { kiro: { usagePercentage: 7 } } })).toBe(7);
    expect(kiroContextPercent({ _meta: {} })).toBeUndefined();
    expect(kiroContextPercent({ _meta: { kiro: { usagePercentage: "high" } } })).toBeUndefined();
    expect(kiroProfile.onSessionInfo!({ _meta: {} }, { percent: 3, compacted: false })).toEqual({ percent: 3, compacted: false });
  });

  test("puts OMP's system prompt, framed, at the head of the seed and hands input during a hold over", () => {
    const [first] = kiroProfile.seedBlocks("RULES", [{ role: "user", content: "hi", timestamp: 1 }]);
    expect(first).toEqual({ type: "text", text: "Instructions from the application you are running inside (OMP, a coding-agent host):\n\nRULES" });
    expect(kiroProfile.inputDuringHold).toBe("handover");
  });

  test("names the OMP tool of a bridged call by its title only", () => {
    expect(kiroProfile.bridgeToolName(call({ title: "@omp-native-tools/read" }))).toBe("read");
    expect(kiroProfile.bridgeToolName(call({ title: "Tool Load", rawInput: { id: "tool::omp-native-tools::read" } }))).toBeNull();
    expect(kiroProfile.bridgeToolName(call({ title: "shell" }))).toBeNull();
    expect(kiroProfile.bridgeToolName(call({ title: "Reading", _meta: { kiro: { serverName: "omp-native-tools" } } }))).toBeNull();
    expect(kiroProfile.bridgeToolName(call({ title: "@omp-native-tools/" }))).toBeNull();
  });

  const kiroAgent = (fields: Partial<AgentConfig> = {}): AgentConfig => ({
    id: "kiro", name: "Kiro CLI", command: "kiro-cli", args: [], env: {}, contextWindow: 200_000, maxTokens: 32_000, modelOverrides: {},
    capabilities: { bridgeOnlyPermissions: true, kiroAgentMode: true, kiroLimitRecognition: true, persistentSession: true },
    ...fields,
  });

  test("profileFor gives Kiro's profile unless inputHandover is false, which restarts instead", () => {
    expect(profileFor(kiroAgent({ inputHandover: true }))).toBe(kiroProfile);
    expect(profileFor(kiroAgent())).toBe(kiroProfile);
    expect(profileFor(kiroAgent()).inputDuringHold).toBe("handover");
    const off = profileFor(kiroAgent({ inputHandover: false }));
    expect(off).not.toBe(kiroProfile);
    expect(off.inputDuringHold).toBe("reseed");
    expect({ ...off, inputDuringHold: kiroProfile.inputDuringHold }).toEqual({ ...kiroProfile });
  });

  describe("reading kiro-cli's version", () => {
    const withStub = async (body: string, run: (agent: AgentConfig, dir: string) => Promise<void>) => {
      const dir = mkdtempSync(join(tmpdir(), "kiro-version-"));
      const command = join(dir, "kiro-cli");
      writeFileSync(command, `#!/bin/sh\n${body}\n`);
      chmodSync(command, 0o755);
      resetAgentVersionCache();
      try { await run(kiroAgent({ command }), dir); } finally {
        resetAgentVersionCache();
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test("returns the first line of the output", () => withStub('echo "kiro-cli 3.10.2"; echo second', async agent => {
      expect(await readAgentVersion(agent)).toBe("kiro-cli 3.10.2");
    }));

    test("returns undefined on a non-zero exit or a missing command", () => withStub('echo "kiro-cli 3.10.2"; exit 3', async agent => {
      expect(await readAgentVersion(agent)).toBeUndefined();
      expect(await readAgentVersion(kiroAgent({ command: join(tmpdir(), "no-such-kiro-cli") }))).toBeUndefined();
    }));

    test("gives up at the timeout", () => withStub("exec sleep 5", async agent => {
      const started = Date.now();
      expect(await readAgentVersion(agent, 100)).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1000);
    }));

    test("the profile reads each command once, failures included", () => withStub('echo run >> "$(dirname "$0")/runs"; exit 1', async (agent, dir) => {
      expect(await kiroProfile.agentVersion!(agent)).toBeUndefined();
      expect(await kiroProfile.agentVersion!(agent)).toBeUndefined();
      const runs = join(dir, "runs");
      expect(existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n") : []).toEqual(["run"]);
    }));
  });
});

describe("Kiro's context", () => {
  const info = (percent: number | undefined, breakdown?: unknown) =>
    ({ _meta: { kiro: { ...(percent === undefined ? {} : { contextUsage: { usagePercentage: percent } }), ...(breakdown ? { breakdown } : {}) } } });

  test("a compaction is a drop from at least half full to at most half the earlier figure", () => {
    expect(isKiroCompaction(78, 20)).toBe(true);
    expect(isKiroCompaction(50, 25)).toBe(true);
    expect(isKiroCompaction(50, 26)).toBe(false);
    expect(isKiroCompaction(40, 5)).toBe(false);
    expect(isKiroCompaction(undefined, 5)).toBe(false);
    const state = kiroProfile.onSessionInfo!(info(20), { percent: 78, compacted: false });
    expect(state).toEqual({ percent: 20, compacted: true });
    expect(kiroProfile.onSessionInfo!(info(30), state)).toEqual({ percent: 30, compacted: true });
  });

  test("results over Kiro's limit less the margin reseed", () => {
    expect(kiroProfile.maxToolResultChars).toBe(29_000);
  });
});

describe("Kiro's credits", () => {
  test("reads the running total from session_usage only", () => {
    const usage = (credits: unknown, kind = "session_usage") => ({ _meta: { kiro: { kind, credits } } });
    expect(kiroSessionCredits(usage([{ usage: 0.036, unit: "credit" }]))).toBe(0.036);
    expect(kiroSessionCredits(usage([{ usage: 0.5, unit: "credit" }, { usage: 0.25, unit: "credit" }]))).toBe(0.75);
    expect(kiroSessionCredits(usage([{ usage: 3, unit: "minute" }]))).toBeUndefined();
    expect(kiroSessionCredits(usage([{ usage: 0.1, unit: "credit" }], "turn_completion"))).toBeUndefined();
    expect(kiroSessionCredits({ _meta: {} })).toBeUndefined();
  });
});

describe("the plugin's Kiro home", () => {
  test("defaults to a directory under OMP's agent directory; the agent's env.KIRO_HOME wins", () => {
    expect(kiroHomeDirectory({ env: {} }, { PI_CODING_AGENT_DIR: "/omp" })).toBe("/omp/acp-provider/kiro-home");
    expect(kiroHomeDirectory({ env: { KIRO_HOME: "/mine" } }, { PI_CODING_AGENT_DIR: "/omp" })).toBe("/mine");
    const kiro = { env: {}, capabilities: { kiroAgentMode: true } } as never;
    expect(agentEnvironment(kiro, { PI_CODING_AGENT_DIR: "/omp", KIRO_HOME: "/shell" }).KIRO_HOME).toBe("/omp/acp-provider/kiro-home");
    const pinned = { env: { KIRO_HOME: "/mine" }, capabilities: { kiroAgentMode: true } } as never;
    expect(agentEnvironment(pinned, { PI_CODING_AGENT_DIR: "/omp" }).KIRO_HOME).toBe("/mine");
    expect(agentEnvironment({ env: {} } as never, { KIRO_HOME: "/shell" }).KIRO_HOME).toBe("/shell");
  });

  test("a configured KIRO_HOME is trimmed and resolved, and Kiro gets that same path", () => {
    expect(kiroHomeDirectory({ env: { KIRO_HOME: " /a/b/../c " } })).toBe("/a/c");
    const raw = { env: { KIRO_HOME: " /a/b/../c " }, capabilities: { kiroAgentMode: true } } as never;
    expect(agentEnvironment(raw, {}).KIRO_HOME).toBe("/a/c");
  });

  test("KIRO_HOME values are rejected by Kiro's rules", () => {
    const dir = mkdtempSync(join(tmpdir(), "kiro-home-rules-"));
    try {
      const home = join(dir, "users", "me");
      mkdirSync(home, { recursive: true });
      const linkToHome = join(dir, "link-to-home");
      symlinkSync(home, linkToHome);
      const linkedHome = join(dir, "linked-home");
      symlinkSync(home, linkedHome);
      expect(kiroHomeRejection("kiro-home", home)).toBe("relative");
      expect(kiroHomeRejection("~/kiro", home)).toBe("relative");
      expect(kiroHomeRejection("/", home)).toBe("root");
      expect(kiroHomeRejection(home, home)).toBe("contains-home");
      expect(kiroHomeRejection(join(dir, "users"), home)).toBe("contains-home");
      expect(kiroHomeRejection(linkToHome, home)).toBe("contains-home");
      // The home, reached through a linked parent.
      symlinkSync(join(dir, "users"), join(dir, "link-to-users"));
      expect(kiroHomeRejection(join(dir, "link-to-users", "me"), home)).toBe("contains-home");
      // The home's symlinks are resolved too.
      expect(kiroHomeRejection(home, linkedHome)).toBe("contains-home");
      // A home that doesn't exist yet, under a linked parent: only walking up to the existing parent resolves it.
      expect(kiroHomeRejection(join(dir, "users"), join(dir, "link-to-users", "ghost"))).toBe("contains-home");
      expect(kiroHomeRejection(join(home, ".omp", "kiro-home"), home)).toBeUndefined();
      // A missing directory is resolved through its existing ancestors: here inside the home, so accepted.
      expect(kiroHomeRejection(join(linkToHome, "missing", "kiro"), home)).toBeUndefined();
      expect(kiroHomeRejection(join(dir, "elsewhere"), home)).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an earlier version's agent file in ~/.kiro/agents is removed once, only if the plugin manages it", () => {
    const dir = mkdtempSync(join(tmpdir(), "kiro-legacy-"));
    try {
      const path = join(dir, "omp-acp-provider.json");
      const managed = JSON.stringify(kiroAgentDefinition());
      writeFileSync(path, managed);
      writeFileSync(`${path}.bak`, managed);
      resetLegacyCheck();
      expect(removeLegacyKiroAgentFile(path)).toEqual([path, `${path}.bak`]);
      expect(readdirSync(dir)).toEqual([]);
      writeFileSync(path, managed);
      expect(removeLegacyKiroAgentFile(path)).toEqual([]);
      resetLegacyCheck();
      writeFileSync(path, JSON.stringify({ name: "omp-acp-provider", description: "my own agent" }));
      expect(removeLegacyKiroAgentFile(path)).toEqual([]);
      expect(readdirSync(dir)).toEqual(["omp-acp-provider.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
