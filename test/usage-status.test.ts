import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../src/config";
import { formatClaudeUsage, formatKiroUsage, readClaudeUsage, UsageStatus, usageReaderFor } from "../src/usage-status";

const agent = (id: string, extra: Partial<AgentConfig> = {}) =>
  ({ id, name: id, command: id, args: [], env: {}, modelOverrides: {}, ...extra }) as AgentConfig;
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

/** The answer kiro-cli 3.13.0 gave on 2026-12-22. */
const kiroData = (days = 40) => ({ success: true, data: {
  usageBreakdowns: [{ resourceType: "CREDIT", used: 965, limit: 965 }],
  bonusCredits: [
    { name: "Kiro holiday credits", used: 707.73, total: 10000, daysUntilExpiry: days },
    { name: "Kiro re:Invent bonus credits", used: 551.02, total: 10000, daysUntilExpiry: days },
    { name: "Trial credits", used: 0, total: 500, daysUntilExpiry: 344 },
  ],
  addOnCredits: [],
} });

describe("usage text", () => {
  test("Claude: 5-hour and weekly percent", () => {
    expect(formatClaudeUsage({ rate_limits: { five_hour: { utilization: 42 }, seven_day: { utilization: 31.4 } } })).toBe("Claude 42%/31%");
    expect(formatClaudeUsage({ rate_limits: { five_hour: null, seven_day: { utilization: 3 } } })).toBe("Claude -/3%");
    expect(formatClaudeUsage({ rate_limits: null })).toBeUndefined();
    expect(formatClaudeUsage(undefined)).toBeUndefined();
  });
  test("Kiro: one percentage over every credit group", () => {
    expect(formatKiroUsage(kiroData())).toBe("Kiro 10%");
    expect(formatKiroUsage({ data: { usageBreakdowns: [] } })).toBeUndefined();
    expect(formatKiroUsage({ success: false })).toBeUndefined();
  });
  test("Kiro: notes a large group in its last week only", () => {
    expect(formatKiroUsage(kiroData(8))).toBe("Kiro 10%");
    expect(formatKiroUsage(kiroData(6))).toBe("Kiro 10% (19k exp 6d)");
    expect(formatKiroUsage({ data: { usageBreakdowns: [{ resourceType: "CREDIT", used: 0, limit: 1000 }],
      bonusCredits: [{ used: 0, total: 50, daysUntilExpiry: 2 }] } })).toBe("Kiro 0%");
  });
});

describe("usage status", () => {
  function setup(refreshMs = 60_000) {
    const shown: (string | undefined)[] = [];
    const reads: string[] = [];
    let fail = false;
    const status = new UsageStatus(a => a.id === "other" ? undefined : async () => {
      reads.push(a.id);
      if (fail) throw new Error("no answer");
      return `${a.id} ${reads.length}%`;
    }, refreshMs);
    const ui = { setStatus: (_key: string, text: string | undefined) => { shown.push(text); } };
    return { status, ui, shown, reads, setFail: (value: boolean) => { fail = value; } };
  }
  test("shows only the agents used, in order of first use", async () => {
    const { status, ui, shown } = setup();
    status.start(ui);
    await settle();
    expect(shown).toEqual([undefined]);
    status.touch(agent("a"));
    await settle();
    expect(shown.at(-1)).toBe("a 1%");
    status.touch(agent("b"));
    status.touch(agent("other"));
    await settle();
    expect(shown.at(-1)).toBe("a 1% b 2%");
  });
  test("a new session starts empty, then reuses a recent reading", async () => {
    const { status, ui, shown, reads } = setup();
    status.start(ui);
    status.touch(agent("a"));
    await settle();
    status.start(ui);
    expect(shown.at(-1)).toBeUndefined();
    status.touch(agent("a"));
    expect(shown.at(-1)).toBe("a 1%");
    expect(reads).toEqual(["a"]);
    status.start(undefined); // clears the pending timer
  });
  test("a burst of requests is read once, and once more afterwards", async () => {
    const { status, ui, reads } = setup(1000);
    status.start(ui);
    for (let i = 0; i < 10; i += 1) { status.touch(agent("a")); await settle(); }
    expect(reads.length).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 1300));
    expect(reads.length).toBe(2);
  });
  test("a failed read reports the error and keeps the last figures", async () => {
    const { status, ui, shown, setFail } = setup(0);
    status.start(ui);
    status.touch(agent("a"));
    await settle();
    setFail(true);
    const errors: unknown[] = [];
    status.touch(agent("a"), error => errors.push(error));
    await settle();
    expect(errors.length).toBe(1);
    expect(shown.at(-1)).toBe("a 1%");
  });
  test("reads nothing without a status bar", async () => {
    const { status, reads } = setup();
    status.touch(agent("a"));
    status.start({ notify: () => {} });
    status.touch(agent("a"));
    await settle();
    expect(reads).toEqual([]);
  });
  test("only Claude and Kiro have readers", () => {
    expect(usageReaderFor(agent("claude"))).toBeDefined();
    expect(usageReaderFor(agent("kiro", { capabilities: { kiroAgentMode: true } }))).toBeDefined();
    expect(usageReaderFor(agent("gemini"))).toBeUndefined();
  });
});

describe("Claude Code's usage request", () => {
  const withFake = async (body: string, run: (path: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
    const path = join(dir, "claude");
    writeFileSync(path, `#!${process.execPath}\n${body}`);
    chmodSync(path, 0o755);
    try { await run(path); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  test("initializes, asks, and returns the text", () => withFake(`
    for await (const line of console) {
      const m = JSON.parse(line);
      const response = m.request.subtype === "get_usage" ? { rate_limits: { five_hour: { utilization: 10 }, seven_day: { utilization: 3 } } } : {};
      console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } }));
    }`, async path => {
    expect(await readClaudeUsage(agent("claude", { env: { CLAUDE_CODE_EXECUTABLE: path } }))).toBe("Claude 10%/3%");
  }));
  test("fails when it exits, hangs or is missing", () => withFake("await new Promise(r => setTimeout(r, 60000));", async path => {
    const config = (file: string) => agent("claude", { env: { CLAUDE_CODE_EXECUTABLE: file } });
    await expect(readClaudeUsage(config(path), 200)).rejects.toThrow("didn't answer");
    await expect(readClaudeUsage(config("/bin/true"))).rejects.toThrow("exited");
    await expect(readClaudeUsage(config(`${path}-missing`))).rejects.toThrow();
  }));
});
