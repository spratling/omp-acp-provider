import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Flag, classifyMessage, is, retriable } from "@oh-my-pi/pi-ai/error";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import {
  applyLimitVerdict, classifyAgentFailure, classifyFinalText, formatDuration, formatLocalTime, type LimitVerdict,
} from "../src/limit-classifier";

type Shape = "message" | "details" | "data-json" | "reply";
type Fixture = {
  now: string;
  matches: { text: string; capturedFrom: string; shape: Shape; expect: { limitKind: string; resetAt: string | null } }[];
  nonMatches: { text: string; why: string; shape?: Shape }[];
};

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "claude-limit-texts.json"), "utf8")) as Fixture;
const now = Date.parse(fixture.now);
const timeZone = "UTC";
const HOUR = 60 * 60 * 1000;
const PROVIDER = "acp-claude";

class FakeRequestError extends Error {
  constructor(message: string, readonly data?: unknown) { super(message); }
}

function classify(text: string, shape: Shape = "message"): LimitVerdict {
  switch (shape) {
    case "message": return classifyAgentFailure(new FakeRequestError(text), { now, timeZone });
    case "details": return classifyAgentFailure(new FakeRequestError("Internal error", { details: text }), { now, timeZone });
    case "data-json": return classifyAgentFailure(new FakeRequestError("Internal error", { error: { message: text } }), { now, timeZone });
    case "reply": return classifyFinalText(text, { now, timeZone });
  }
}

function errorMessage() {
  return { role: "assistant", api: "omp-acp-agent", provider: PROVIDER, model: "claude/opus", stopReason: "error" } as {
    api: string; provider: string; model: string;
    errorMessage?: string; errorClassificationMessage?: string; errorStatus?: number; errorId?: number; errorModelScoped?: boolean;
  };
}

describe("classifyAgentFailure and classifyFinalText", () => {
  for (const entry of fixture.matches) {
    test(`matches ${entry.shape}: ${entry.text}`, () => {
      const verdict = classify(entry.text, entry.shape);
      expect(verdict.kind).toBe("usage-limit");
      if (verdict.kind !== "usage-limit") return;
      expect(verdict.limitKind).toBe(entry.expect.limitKind as typeof verdict.limitKind);
      if (entry.expect.resetAt === null) expect(verdict.resetAt).toBeUndefined();
      else expect(verdict.resetAt).toBe(Date.parse(entry.expect.resetAt));
    });
  }

  for (const entry of fixture.nonMatches) {
    test(`does not match ${entry.why}`, () => {
      expect(classify(entry.text, entry.shape)).toEqual({ kind: "other" });
    });
  }

  test("an error reply text matches only as a whole", () => {
    expect(classifyFinalText("Done. You've hit your session limit · resets 3pm (UTC)", { now, timeZone }).kind).toBe("other");
    expect(classifyAgentFailure(new FakeRequestError("Done. You've hit your session limit · resets 3pm (UTC)"), { now, timeZone }).kind)
      .toBe("usage-limit");
  });

  test("uses a stated time zone and otherwise the system one", () => {
    const zoned = classify("You've hit your session limit · resets 11pm (Asia/Tokyo)");
    const plain = classifyAgentFailure(new FakeRequestError("You've hit your session limit · resets 11pm"), { now, timeZone: "Asia/Tokyo" });
    // 11pm in Tokyo is 14:00 UTC, already past at 20:00 UTC, so the next one.
    expect(zoned).toMatchObject({ resetAt: Date.parse("2026-12-12T14:00:00Z") });
    expect(plain).toMatchObject({ resetAt: Date.parse("2026-12-12T14:00:00Z") });
  });

  test("ignores an unknown time zone name and uses the system one", () => {
    expect(classify("You've hit your session limit · resets 11pm (Mars/Olympus)"))
      .toMatchObject({ resetAt: Date.parse("2026-12-11T23:00:00Z") });
  });

  test("reads a string error and an error with nothing in it", () => {
    expect(classifyAgentFailure("Internal error: You've hit your usage limit", { now, timeZone }).kind).toBe("usage-limit");
    expect(classifyAgentFailure(undefined, { now, timeZone })).toEqual({ kind: "other" });
    expect(classifyAgentFailure(42, { now, timeZone })).toEqual({ kind: "other" });
  });

  test("the display line names the kind and the local reset time", () => {
    expect(classify("You've hit your session limit · resets 11pm (America/Los_Angeles)")).toMatchObject({
      displayText: "Claude usage limit reached (5-hour limit), resets 2026-12-12 07:00 UTC.",
    });
    expect(classify("You've hit your usage limit")).toMatchObject({ displayText: "Claude usage limit reached (limit)." });
  });
});

describe("applyLimitVerdict through OMP's own classification", () => {
  for (const entry of fixture.matches) {
    test(`OMP reads ${entry.text} as a usage limit with its reset`, () => {
      const verdict = classify(entry.text, entry.shape);
      const message = errorMessage();
      // A threshold larger than any fixture reset, so a weekly limit gives the usage-limit form.
      const applied = applyLimitVerdict(message, verdict, { now, timeZone, weeklyStopThresholdMs: 30 * 24 * HOUR });
      expect(applied?.stopped).toBe(false);
      expect(message.errorStatus).toBe(429);
      expect(message.errorId).toBeDefined();
      expect(message.errorId).toBe(classifyMessage({ ...message, errorId: undefined }));
      expect(is(message.errorId, Flag.UsageLimit)).toBe(true);
      expect(message.errorClassificationMessage).not.toContain("Internal error");
      const expectedDelay = entry.expect.resetAt === null ? undefined : Date.parse(entry.expect.resetAt) - now;
      for (const text of [message.errorMessage, message.errorClassificationMessage]) {
        const hint = extractProviderRetryHint(PROVIDER, text);
        if (expectedDelay === undefined) expect(hint).toBeUndefined();
        else expect(hint).toBe(expectedDelay);
      }
      expect(message.errorModelScoped === true).toBe(entry.expect.limitKind === "model");
    });
  }

  test("writes the exact texts for a 5-hour limit", () => {
    const message = errorMessage();
    applyLimitVerdict(message, classify("You've hit your session limit · resets 11pm (America/Los_Angeles)"),
      { now, timeZone, weeklyStopThresholdMs: 12 * HOUR });
    expect(message.errorClassificationMessage).toBe("Claude usage limit reached (5-hour limit). retry-after-ms=39600000");
    expect(message.errorMessage).toBe("Claude usage limit reached (5-hour limit), resets 2026-12-12 07:00 UTC. retry-after-ms=39600000");
  });

  test("a weekly limit within the threshold falls back, and says so", () => {
    const message = errorMessage();
    const applied = applyLimitVerdict(message, classify("You've hit your weekly limit · resets 11pm (UTC)"),
      { now, timeZone, weeklyStopThresholdMs: 12 * HOUR });
    expect(applied).toEqual({
      stopped: false,
      displayText: "Claude usage limit reached (WEEKLY limit), resets 2026-12-11 23:00 UTC. "
        + "With automatic fallback on, the fallback model is used until then.",
    });
    expect(message.errorClassificationMessage).toBe("Claude usage limit reached (weekly limit). retry-after-ms=10800000");
    expect(is(message.errorId, Flag.UsageLimit)).toBe(true);
  });

  test("a weekly limit beyond the threshold stops: neither a usage limit nor retriable", () => {
    const message = errorMessage();
    const applied = applyLimitVerdict(message, classify("You've hit your weekly limit · resets Dec 14, 3pm (America/Los_Angeles)", "details"),
      { now, timeZone, weeklyStopThresholdMs: 12 * HOUR });
    expect(applied).toEqual({
      stopped: true,
      displayText: "Claude's weekly allowance is used up until 2026-12-14 23:00 UTC. Stopped instead of switching to the "
        + "fallback, because the reset is more than 12 hours away. Use /model to continue on another model.",
    });
    expect(message.errorStatus).toBeUndefined();
    expect(message.errorMessage).toBe(applied?.displayText);
    expect(is(message.errorId, Flag.UsageLimit)).toBe(false);
    expect(is(message.errorId, Flag.Transient)).toBe(false);
    expect(retriable(message.errorId)).toBe(false);
    expect(extractProviderRetryHint(PROVIDER, message.errorMessage)).toBeUndefined();
  });

  test("a threshold of 0 stops on every weekly limit with a reset time", () => {
    const message = errorMessage();
    expect(applyLimitVerdict(message, classify("You've hit your weekly limit · resets 11pm (UTC)"),
      { now, timeZone, weeklyStopThresholdMs: 0 })?.stopped).toBe(true);
    expect(message.errorMessage).toContain("more than 0 minutes away");
  });

  test("a weekly limit without a reset time is reported as a usage limit", () => {
    const message = errorMessage();
    const applied = applyLimitVerdict(message, classify("You've hit your weekly limit"), { now, timeZone, weeklyStopThresholdMs: 0 });
    expect(applied?.stopped).toBe(false);
    expect(message.errorMessage).toBe("Claude usage limit reached (weekly limit).");
    expect(is(message.errorId, Flag.UsageLimit)).toBe(true);
  });

  test("a verdict of other changes nothing", () => {
    const message = { ...errorMessage(), errorMessage: "boom" };
    expect(applyLimitVerdict(message, { kind: "other" }, { now, weeklyStopThresholdMs: 0 })).toBeUndefined();
    expect(message).toEqual({ ...errorMessage(), errorMessage: "boom" });
  });
});

describe("formatting", () => {
  test("formats durations", () => {
    expect(formatDuration(12 * HOUR)).toBe("12 hours");
    expect(formatDuration(30 * HOUR)).toBe("1 day 6 hours");
    expect(formatDuration(90 * 60_000)).toBe("1 hour 30 minutes");
    expect(formatDuration(60_000)).toBe("1 minute");
    expect(formatDuration(0)).toBe("0 minutes");
  });

  test("formats local times with the zone's short name", () => {
    expect(formatLocalTime(Date.parse("2026-12-14T23:00:00Z"), "America/Los_Angeles")).toBe("2026-12-14 15:00 PST");
    expect(formatLocalTime(Date.parse("2026-07-01T09:05:00Z"), "UTC")).toBe("2026-07-01 09:05 UTC");
  });
});

describe("installed OMP version", () => {
  // Releases within a major version come almost daily; `bun run test:omp` tests against the installed one.
  test("the installed @oh-my-pi/pi-ai has the major version of `omp --version`", () => {
    // The package's entry point is src/index.ts, one folder below its package.json.
    const packagePath = join(dirname(fileURLToPath(import.meta.resolve("@oh-my-pi/pi-ai"))), "..", "package.json");
    const installed = (JSON.parse(readFileSync(packagePath, "utf8")) as { version: string }).version;
    // `bun run test` puts node_modules/.bin first, whose `omp` is the package's own version.
    const path = (process.env.PATH ?? "").split(delimiter).filter(entry => !/node_modules[\\/]\.bin[\\/]?$/.test(entry)).join(delimiter);
    let output: string;
    try {
      output = execFileSync("omp", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: path } });
    } catch {
      console.warn("Skipped the OMP version check: `omp` is not on PATH.");
      return;
    }
    const running = /^omp\/(\d+)\./.exec(output.trim())?.[1];
    expect(running).toBeDefined();
    expect(installed.split(".")[0]).toBe(running!);
  });
});
