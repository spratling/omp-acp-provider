import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Flag, is } from "@oh-my-pi/pi-ai/error";
import { applyKiroLimit, classifyKiroFailure, ensureKiroAgentFile, kiroAgentDefinition, kiroModeOption } from "../src/kiro";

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
