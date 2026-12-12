import { describe, expect, test } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai";
import { applyContextUsage, mapPromptUsage, scaledContextTokens, type ContextUsageState } from "../src/usage-mapper";

const model = { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

describe("mapPromptUsage", () => {
  test("maps ACP token counts and prices each component", () => {
    const usage = mapPromptUsage({
      inputTokens: 1000, outputTokens: 200, cachedReadTokens: 5000, cachedWriteTokens: 400, totalTokens: 6600,
    }, model);
    expect(usage).toMatchObject({ input: 1000, output: 200, cacheRead: 5000, cacheWrite: 400, totalTokens: 6600 });
    expect(usage?.cost.input).toBeCloseTo(0.003, 10);
    expect(usage?.cost.output).toBeCloseTo(0.003, 10);
    expect(usage?.cost.cacheRead).toBeCloseTo(0.0015, 10);
    expect(usage?.cost.cacheWrite).toBeCloseTo(0.0015, 10);
    expect(usage?.cost.total).toBeCloseTo(0.009, 10);
  });

  test("computes the total from the four counts, not the agent's total", () => {
    expect(mapPromptUsage({ inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 4, totalTokens: 99 }, model)
      ?.totalTokens).toBe(10);
  });

  test("leaves a missing or malformed field at zero", () => {
    const usage = mapPromptUsage({ inputTokens: 10, outputTokens: -5, cachedReadTokens: "7", cachedWriteTokens: 1.5 }, model);
    expect(usage).toMatchObject({ input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 });
    expect(usage?.cost.total).toBeCloseTo(0.00003, 10);
  });

  test("returns undefined when there is nothing to read", () => {
    for (const raw of [undefined, null, "usage", 42, {}, { inputTokens: Number.NaN, outputTokens: null }]) {
      expect(mapPromptUsage(raw, model)).toBeUndefined();
    }
  });
});

describe("applyContextUsage", () => {
  test("takes the context size from usage_update.used", () => {
    const usage = zeroUsage();
    const state: ContextUsageState = {};
    applyContextUsage(usage, { used: 1200 }, state);
    expect(usage.contextTokens).toBe(1200);
    applyContextUsage(usage, { used: 1500 }, state);
    expect(usage.contextTokens).toBe(1500);
  });

  test("ignores a 0 after a nonzero value in the same ACP session", () => {
    const usage = zeroUsage();
    const state: ContextUsageState = {};
    applyContextUsage(usage, { used: 1200 }, state);
    applyContextUsage(usage, { used: 0 }, state);
    expect(usage.contextTokens).toBe(1200);
    expect(state.last).toBe(1200);
  });

  test("accepts a 0 before any nonzero value", () => {
    const usage = zeroUsage();
    applyContextUsage(usage, { used: 0 }, {});
    expect(usage.contextTokens).toBe(0);
  });

  test("ignores malformed values", () => {
    const usage = zeroUsage();
    const state: ContextUsageState = {};
    applyContextUsage(usage, { used: 800 }, state);
    for (const used of [-1, 1.5, "900", null, undefined]) applyContextUsage(usage, { used }, state);
    expect(usage.contextTokens).toBe(800);
  });

  test("carries the last value forward to a request with no usage_update", () => {
    const state: ContextUsageState = {};
    applyContextUsage(zeroUsage(), { used: 2400 }, state);
    const next = zeroUsage();
    applyContextUsage(next, undefined, state);
    expect(next.contextTokens).toBe(2400);
  });

  test("leaves contextTokens unset when nothing has been seen", () => {
    const usage = zeroUsage();
    applyContextUsage(usage, undefined, {});
    expect(usage.contextTokens).toBeUndefined();
  });
});

describe("scaledContextTokens", () => {
  test("maps Kiro's 80% to the full window and caps above it", () => {
    expect(scaledContextTokens(128_000, 40)).toBe(64_000);
    expect(scaledContextTokens(128_000, 80)).toBe(128_000);
    expect(scaledContextTokens(128_000, 95)).toBe(128_000);
    expect(scaledContextTokens(128_000, 0)).toBe(0);
    // OMP's default trigger for a 128k window (window less max(15%, 16,384)) is reached at 68%.
    expect(scaledContextTokens(128_000, 68)).toBe(108_800);
  });
});
