import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_LOG_MAX_AGE_MS, openSessionLog, sanitizeLogName, sessionLogDirectory } from "../src/session-log";

function withAgentDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "omp-acp-session-log-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("session log", () => {
  test("names the file after a sanitized session id and the agent id", () => {
    withAgentDir(dir => {
      const log = openSessionLog(dir, "../../etc/pass wd:1", "claude");
      expect(log.path).toBe(join(dir, "logs", "acp-provider", "______etc_pass_wd_1-claude.log"));
      expect(sanitizeLogName("")).toBe("_");
      expect(sanitizeLogName("a-b_C9")).toBe("a-b_C9");
    });
  });

  test("touches nothing until the first write", () => {
    withAgentDir(dir => {
      openSessionLog(dir, "session", "claude");
      expect(existsSync(sessionLogDirectory(dir))).toBe(false);
    });
  });

  test("creates the folder with mode 0700 and the file with mode 0600", () => {
    withAgentDir(dir => {
      const log = openSessionLog(dir, "session", "claude");
      log.write("limit-verdict", { verdict: "other" });
      expect(statSync(sessionLogDirectory(dir)).mode & 0o777).toBe(0o700);
      expect(statSync(log.path).mode & 0o777).toBe(0o600);
    });
  });

  test("writes one JSON object per line", () => {
    withAgentDir(dir => {
      const log = openSessionLog(dir, "session", "claude", () => Date.parse("2026-12-11T20:00:00Z"));
      log.write("limit-verdict", { verdict: "other", errorTexts: ["line one\nline two"] });
      log.write("limit-verdict", { verdict: "usage-limit", limitKind: "weekly" });
      const lines = readFileSync(log.path, "utf8").trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines.map(line => JSON.parse(line))).toEqual([
        { time: "2026-12-11T20:00:00.000Z", event: "limit-verdict", verdict: "other", errorTexts: ["line one\nline two"] },
        { time: "2026-12-11T20:00:00.000Z", event: "limit-verdict", verdict: "usage-limit", limitKind: "weekly" },
      ]);
    });
  });

  test("deletes logs older than 7 days when a new one opens", () => {
    withAgentDir(dir => {
      const folder = sessionLogDirectory(dir);
      mkdirSync(folder, { recursive: true });
      const old = join(folder, "old-claude.log");
      const recent = join(folder, "recent-claude.log");
      const other = join(folder, "notes.txt");
      for (const path of [old, recent, other]) writeFileSync(path, "x");
      const now = Date.now();
      const oldTime = (now - SESSION_LOG_MAX_AGE_MS - 60_000) / 1000;
      utimesSync(old, oldTime, oldTime);
      utimesSync(other, oldTime, oldTime);
      openSessionLog(dir, "new", "claude").write("limit-verdict", {});
      expect(existsSync(old)).toBe(false);
      expect(existsSync(recent)).toBe(true);
      expect(existsSync(other)).toBe(true);
    });
  });

  test("never throws when the log can't be written", () => {
    withAgentDir(dir => {
      writeFileSync(join(dir, "logs"), "a file where the folder should be");
      expect(() => openSessionLog(dir, "session", "claude").write("limit-verdict", {})).not.toThrow();
    });
  });
});
