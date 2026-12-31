import { describe, expect, it } from "vitest";

import { parseSyncFrequencyMs } from "./duration";

describe("parseSyncFrequencyMs — bare seconds (upstream custom deserializer)", () => {
  it("accepts integer and float seconds", () => {
    expect(parseSyncFrequencyMs("300")).toBe(300_000);
    expect(parseSyncFrequencyMs("30.0")).toBe(30_000);
    expect(parseSyncFrequencyMs("0")).toBe(0);
    expect(parseSyncFrequencyMs("  5  ")).toBe(5_000);
  });

  it("rejects negative and non-numeric bare values", () => {
    expect(parseSyncFrequencyMs("-5")).toBeUndefined();
    expect(parseSyncFrequencyMs("abc")).toBeUndefined();
    expect(parseSyncFrequencyMs("")).toBeUndefined();
  });
});

describe("parseSyncFrequencyMs — humantime", () => {
  it("parses single and compound units", () => {
    expect(parseSyncFrequencyMs("5m")).toBe(300_000);
    expect(parseSyncFrequencyMs("90s")).toBe(90_000);
    expect(parseSyncFrequencyMs("1h 30m")).toBe(5_400_000);
    expect(parseSyncFrequencyMs("2days")).toBe(172_800_000);
    expect(parseSyncFrequencyMs("1.5h")).toBe(5_400_000);
  });

  it("rejects malformed humantime", () => {
    expect(parseSyncFrequencyMs("5x")).toBeUndefined();
    expect(parseSyncFrequencyMs("m")).toBeUndefined();
    expect(parseSyncFrequencyMs("5m 10")).toBeUndefined();
    expect(parseSyncFrequencyMs("-1h")).toBeUndefined();
  });
});
