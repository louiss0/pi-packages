import { describe, expect, it } from "vitest";

import {
  applyCwdBoost,
  compareRankedCommands,
  computeFrecency,
  DEFAULT_CWD_FRECENCY_BOOST,
  DEFAULT_FRECENCY_MULTIPLIERS,
  scoreCommandStats,
} from "./frecency";

const SECOND = 1_000_000_000n;
const NOW = 1_800_000_000_000_000_000n; // fixed evaluation instant

function ns(secondsAgo: number): bigint {
  return NOW - BigInt(secondsAgo) * SECOND;
}

describe("computeFrecency", () => {
  it("mirrors the upstream recency buckets", () => {
    // age_hours = 0 → 100; frequency ln(1)*20 = 0 → score 100.
    expect(computeFrecency(1, ns(0), NOW)).toBe(100);
    // 3h ago → bucket 90.
    expect(computeFrecency(1, ns(3 * 3600), NOW)).toBe(90);
    // 12h ago → bucket 70.
    expect(computeFrecency(1, ns(12 * 3600), NOW)).toBe(70);
    // 48h ago → bucket 50.
    expect(computeFrecency(1, ns(48 * 3600), NOW)).toBe(50);
    // 100h ago → bucket 30.
    expect(computeFrecency(1, ns(100 * 3600), NOW)).toBe(30);
    // 200h ago → bucket 15.
    expect(computeFrecency(1, ns(200 * 3600), NOW)).toBe(15);
    // 800h ago → floor bucket 5.
    expect(computeFrecency(1, ns(800 * 3600), NOW)).toBe(5);
  });

  it("adds the dampened frequency component", () => {
    // e^1 ≈ 2.718 runs → ln(3)*20 ≈ 21.97 frequency on top of recency 100.
    const recent = computeFrecency(3, ns(0), NOW);
    expect(recent).toBeGreaterThan(100);
    expect(recent).toBeLessThanOrEqual(200);
    // Frequency is capped at 100: huge run counts can't exceed recency+100.
    expect(computeFrecency(1_000_000, ns(0), NOW)).toBe(200);
  });

  it("applies upstream multipliers and clamps negatives", () => {
    const base = computeFrecency(3, ns(0), NOW);
    const boosted = computeFrecency(3, ns(0), NOW, {
      recency: 2,
      frequency: 1,
      frecency: 1,
    });
    expect(boosted).toBeGreaterThan(base);
    const zeroed = computeFrecency(3, ns(0), NOW, {
      recency: -5,
      frequency: -5,
      frecency: -5,
    });
    expect(zeroed).toBe(0);
  });

  it("treats future timestamps as age zero", () => {
    expect(computeFrecency(1, NOW + SECOND, NOW)).toBe(100);
  });
});

describe("applyCwdBoost / scoreCommandStats", () => {
  it("boosts only commands with runs in the current directory", () => {
    const stats = {
      command: "git status",
      runs: 2,
      lastTimestampNs: ns(0),
      cwdRuns: 1,
    };
    const boosted = scoreCommandStats(stats, { nowNs: NOW });
    const plain = scoreCommandStats({ ...stats, cwdRuns: 0 }, { nowNs: NOW });
    expect(boosted.score).toBe(plain.score * DEFAULT_CWD_FRECENCY_BOOST);
    expect(applyCwdBoost(50, 0, 2)).toBe(50);
    expect(applyCwdBoost(50, 3, 2)).toBe(100);
  });

  it("honours an explicit boost of 1 (no cwd effect)", () => {
    const stats = {
      command: "x",
      runs: 1,
      lastTimestampNs: ns(0),
      cwdRuns: 5,
    };
    expect(scoreCommandStats(stats, { nowNs: NOW, cwdBoost: 1 }).score).toBe(
      scoreCommandStats({ ...stats, cwdRuns: 0 }, { nowNs: NOW }).score,
    );
  });

  it("ships upstream's all-1.0 multiplier defaults", () => {
    expect(DEFAULT_FRECENCY_MULTIPLIERS).toEqual({
      recency: 1,
      frequency: 1,
      frecency: 1,
    });
  });
});

describe("compareRankedCommands", () => {
  it("orders score desc, timestamp desc, command asc", () => {
    const mk = (score: number, ts: bigint, command: string) => ({
      score,
      lastTimestampNs: ts,
      command,
    });
    // ns(0) is the newest timestamp; ns(100) is older.
    const sorted = [
      mk(10, ns(0), "low-score"),
      mk(20, ns(100), "older-newer-score"),
      mk(20, ns(0), "b-tie"),
      mk(20, ns(0), "a-tie"),
    ].sort(compareRankedCommands);
    expect(sorted.map((r) => r.command)).toEqual([
      "a-tie",
      "b-tie",
      "older-newer-score",
      "low-score",
    ]);
  });
});
