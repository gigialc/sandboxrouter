import { describe, expect, it } from "vitest";
import { cappedByLimit } from "../src/leaderboard.js";

describe("cappedByLimit", () => {
  it("marks a batch an account limit stopped short as not tested, whatever the provider", () => {
    expect(cappedByLimit({ n: 100, ok: 10, limited: 90 })).toBe(true);
    expect(cappedByLimit({ n: 100, ok: 81, limited: 19 })).toBe(true);
    expect(cappedByLimit({ n: 10, ok: 0, limited: 10 })).toBe(true);
  });
  it("keeps complete batches and real failures as results", () => {
    expect(cappedByLimit({ n: 100, ok: 100, limited: 0 })).toBe(false);
    expect(cappedByLimit({ n: 10, ok: 8, limited: 0 })).toBe(false);
    expect(cappedByLimit({ n: 10, ok: 8 })).toBe(false);
  });
});
