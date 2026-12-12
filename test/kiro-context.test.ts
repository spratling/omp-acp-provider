import { describe, expect, test } from "bun:test";
import { seedKiroWindows } from "../src/kiro-context";

describe("Kiro's window list", () => {
  test("holds the Stage 0 measurements at 75%", () => {
    const seed = seedKiroWindows();
    expect(seed["claude-sonnet-5.5"]).toBe(875_000);
    expect(seed["deepseek-3.2"]).toBe(118_000);
    expect(seed.auto).toBeUndefined();
    expect(Object.keys(seed)).toHaveLength(23);
  });
});
