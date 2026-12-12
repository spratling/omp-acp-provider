import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatTokens, kiroWindowsPath, restartNotice, seedKiroWindows, startupKiroWindows, storeLearnedKiroWindow, windowDiffers,
} from "../src/kiro-context";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "kiro-context-")); dirs.push(dir); return dir; };

describe("Kiro's window list", () => {
  test("the seed holds the Stage 0 measurements at 75%", () => {
    const seed = seedKiroWindows();
    expect(seed["claude-sonnet-5.5"]).toBe(875_000);
    expect(seed["deepseek-3.2"]).toBe(118_000);
    expect(seed.auto).toBeUndefined();
    expect(Object.keys(seed)).toHaveLength(23);
  });

  test("learned values overlay the seed at startup, and storing keeps other models", () => {
    const dir = tempDir();
    expect(startupKiroWindows(dir).get("claude-sonnet-5.5")).toBe(875_000);
    storeLearnedKiroWindow(dir, "claude-sonnet-5.5", 600_000);
    storeLearnedKiroWindow(dir, "new-model", 300_000);
    const windows = startupKiroWindows(dir);
    expect(windows.get("claude-sonnet-5.5")).toBe(600_000);
    expect(windows.get("new-model")).toBe(300_000);
    expect(windows.get("claude-opus-5.5")).toBe(875_000);
    expect(JSON.parse(readFileSync(kiroWindowsPath(dir), "utf8"))).toEqual({ windows: { "claude-sonnet-5.5": 600_000, "new-model": 300_000 } });
  });

  test("an unreadable or malformed learned file falls back to the seed", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "acp-provider"), { recursive: true });
    writeFileSync(kiroWindowsPath(dir), "{ not json");
    expect(startupKiroWindows(dir).get("claude-sonnet-5.5")).toBe(875_000);
    writeFileSync(kiroWindowsPath(dir), JSON.stringify({ windows: { "claude-sonnet-5.5": "big", x: -1 } }));
    expect(startupKiroWindows(dir).get("claude-sonnet-5.5")).toBe(875_000);
    expect(startupKiroWindows(dir).has("x")).toBe(false);
  });

  test("a value within 10% doesn't count as different", () => {
    expect(windowDiffers(undefined, 1)).toBe(true);
    expect(windowDiffers(100_000, 110_000)).toBe(false);
    expect(windowDiffers(100_000, 110_001)).toBe(true);
    expect(windowDiffers(100_000, 89_999)).toBe(true);
  });

  test("the restart notice for a larger and a smaller window", () => {
    expect(formatTokens(128_000)).toBe("128k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_504_000)).toBe("1.5M");
    expect(restartNotice("claude-sonnet-5.5", 128_000, 750_000)).toBe(
      "Kiro claude-sonnet-5.5: context capped at 128k this session, the model supports about 1M. Restart OMP to use up to 750k.");
    expect(restartNotice("deepseek-3.2", 875_000, 118_000)).toBe(
      "Kiro deepseek-3.2: context set to 875k this session, but the model supports only about 157k. "
      + "Restart OMP to use 118k, which OMP compacts within.");
    expect(restartNotice("claude-sonnet-5.5", 875_000, 900_000)).toBeUndefined();
  });
});
