import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Flag, is } from "@oh-my-pi/pi-ai/error";
import { applyKiroLimit, classifyKiroFailure, ensureKiroAgentFile, kiroAgentDefinition, kiroModeOption, lockKiroMode, ModeLockError } from "../src/kiro";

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
        (event, data) => events.push([event, data]));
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
