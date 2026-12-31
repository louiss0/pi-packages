import { describe, expect, it } from "vitest";

import { isSupportedDaemonBuild, parseDaemonBuild } from "./build";

describe("parseDaemonBuild", () => {
  it("parses a release build without metadata", () => {
    expect(parseDaemonBuild("18.30.0")).toEqual({
      raw: "18.30.0",
      version: "18.30.0",
      major: 18,
      minor: 30,
      patch: 0,
    });
  });

  it("parses a git-checkout build with sha metadata", () => {
    const build = parseDaemonBuild("18.30.0+a4c2f00deadbeef");
    expect(build?.raw).toBe("18.30.0+a4c2f00deadbeef");
    expect(build?.version).toBe("18.30.0");
    expect(build?.major).toBe(18);
  });

  it("parses desktop-capture feature metadata", () => {
    const build = parseDaemonBuild("18.30.1+a4c2f00.desktop-capture");
    expect(build?.version).toBe("18.30.1");
    expect(build?.patch).toBe(1);
  });

  it("parses a prerelease build", () => {
    const build = parseDaemonBuild("18.30.0-rc.1+abc123");
    expect(build?.version).toBe("18.30.0-rc.1");
    expect(build?.major).toBe(18);
    expect(build?.minor).toBe(30);
  });

  it.each([
    "",
    "garbage",
    "18.30",
    "18.30.0.1",
    "v18.30.0",
    "18.30.0+",
    "18.30.0+bad_meta!",
    "18.30.0-",
    "18..30.0",
    "18.30.x",
  ])("rejects malformed build %j", (raw) => {
    expect(parseDaemonBuild(raw)).toBeUndefined();
  });
});

describe("isSupportedDaemonBuild", () => {
  it.each([
    ["18.30.0", true],
    ["18.30.0+a4c2f00", true],
    ["18.30.1+abc.desktop-capture", true],
    ["18.30.0-rc.1+abc", true],
    ["18.29.9+abc", false],
    ["18.31.0+abc", false],
    ["17.30.0+abc", false],
    ["19.30.0+abc", false],
  ])("%s -> %s", (raw, expected) => {
    const build = parseDaemonBuild(raw);
    expect(build).toBeDefined();
    expect(isSupportedDaemonBuild(build!)).toBe(expected);
  });
});
