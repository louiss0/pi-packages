import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PI_PACKAGE_NAME,
  buildPiUpdateCommand,
  buildSelfUpdateLauncherContent,
  evaluateFiredOutcome,
  evaluatePiRelease,
  isNewerPiRelease,
  isPiUpdateInFlight,
  readPiSelfUpdateState,
  startPiSelfUpdate,
  writePiSelfUpdateState,
} from "../src/self-update";
import { readHistory } from "../src/state";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "extmgr-self-update-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("isNewerPiRelease", () => {
  it("accepts strictly newer semver versions", () => {
    expect(isNewerPiRelease("1.9.0", "1.8.0")).toBe(true);
    expect(isNewerPiRelease("1.8.0", "1.8.0")).toBe(false);
    expect(isNewerPiRelease("1.7.9", "1.8.0")).toBe(false);
  });

  it("rejects non-semver input conservatively", () => {
    expect(isNewerPiRelease("nightly", "1.8.0")).toBe(false);
    expect(isNewerPiRelease("1.9.0", "dev")).toBe(false);
  });
});

describe("evaluatePiRelease", () => {
  it("flags same-package semver-newer releases as available", () => {
    expect(evaluatePiRelease({ version: "1.9.0" }, "1.8.0")).toEqual({
      kind: "available",
      version: "1.9.0",
    });
  });

  it("flags the release as available when the API confirms the same package name", () => {
    expect(
      evaluatePiRelease(
        { version: "1.9.0", packageName: PI_PACKAGE_NAME },
        "1.8.0",
      ),
    ).toEqual({ kind: "available", version: "1.9.0" });
  });

  it("never offers a package-name migration", () => {
    expect(
      evaluatePiRelease({ version: "2.0.0", packageName: "@evil/pi" }, "1.8.0"),
    ).toEqual({ kind: "migration", version: "2.0.0", packageName: "@evil/pi" });
  });

  it("treats same or older versions as up-to-date", () => {
    expect(evaluatePiRelease({ version: "1.8.0" }, "1.8.0")).toEqual({
      kind: "up-to-date",
    });
    expect(evaluatePiRelease({ version: "1.7.0" }, "1.8.0")).toEqual({
      kind: "up-to-date",
    });
  });
});

describe("evaluateFiredOutcome", () => {
  const firedAt = new Date("2026-12-21T10:00:00Z");

  it("is applied when the running version covers the fired version", () => {
    expect(
      evaluateFiredOutcome(
        { version: "1.9.0", firedAt: firedAt.toISOString() },
        "1.9.0",
        new Date("2026-12-21T10:02:00Z"),
      ),
    ).toBe("applied");
  });

  it("is pending inside the grace window", () => {
    expect(
      evaluateFiredOutcome(
        { version: "1.9.0", firedAt: firedAt.toISOString() },
        "1.8.0",
        new Date("2026-12-21T10:10:00Z"),
      ),
    ).toBe("pending");
  });

  it("is failed once the grace window passes without the version landing", () => {
    expect(
      evaluateFiredOutcome(
        { version: "1.9.0", firedAt: firedAt.toISOString() },
        "1.8.0",
        new Date("2026-12-21T11:00:00Z"),
      ),
    ).toBe("failed");
  });

  it("is failed when the fired timestamp is unparseable", () => {
    expect(
      evaluateFiredOutcome({ version: "1.9.0", firedAt: "junk" }, "1.8.0"),
    ).toBe("failed");
  });
});

describe("buildPiUpdateCommand", () => {
  it("runs the cli entrypoint through the current runtime for script installs", () => {
    expect(
      buildPiUpdateCommand(
        [
          "node",
          "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
        ],
        "/usr/bin/node",
      ),
    ).toEqual({
      command: "/usr/bin/node",
      args: [
        "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
        "update",
      ],
    });
  });

  it("invokes the executable directly for compiled binary installs", () => {
    expect(
      buildPiUpdateCommand(["/usr/local/bin/pi"], "/usr/local/bin/pi"),
    ).toEqual({
      command: "/usr/local/bin/pi",
      args: ["update"],
    });
  });
});

describe("pi self-update state", () => {
  it("round-trips fired entries and check timestamps", async () => {
    const agentDir = await tempDir();
    await writePiSelfUpdateState(agentDir, {
      lastCheckedAt: "2026-12-21T09:00:00Z",
      fired: { version: "1.9.0", firedAt: "2026-12-21T09:30:00Z" },
    });
    const state = await readPiSelfUpdateState(agentDir);
    expect(state.fired?.version).toBe("1.9.0");
    expect(state.lastCheckedAt).toBe("2026-12-21T09:00:00Z");
  });

  it("drops undefined keys so cleared entries stay cleared", async () => {
    const agentDir = await tempDir();
    await writePiSelfUpdateState(agentDir, {
      fired: { version: "1.9.0", firedAt: "2026-12-21T09:30:00Z" },
    });
    await writePiSelfUpdateState(agentDir, { fired: undefined });
    const state = await readPiSelfUpdateState(agentDir);
    expect(state.fired).toBeUndefined();
  });

  it("reads missing state as empty", async () => {
    const agentDir = await tempDir();
    expect(await readPiSelfUpdateState(agentDir)).toEqual({});
  });
});

describe("isPiUpdateInFlight", () => {
  it("is true while the same version is inside the grace window", () => {
    const now = new Date();
    expect(
      isPiUpdateInFlight(
        {
          fired: {
            version: "1.9.0",
            firedAt: new Date(now.getTime() - 5 * 60 * 1000).toISOString(),
          },
        },
        "1.9.0",
        "1.8.0",
        now,
      ),
    ).toBe(true);
  });

  it("is false for a different version or a completed window", () => {
    const now = new Date();
    const firedAt = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    expect(
      isPiUpdateInFlight(
        { fired: { version: "1.9.0", firedAt } },
        "1.9.1",
        "1.8.0",
        now,
      ),
    ).toBe(false);
    const old = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    expect(
      isPiUpdateInFlight(
        { fired: { version: "1.9.0", firedAt: old } },
        "1.9.0",
        "1.8.0",
        now,
      ),
    ).toBe(false);
  });

  it("is false once the running version covers the fired one", () => {
    const now = new Date();
    expect(
      isPiUpdateInFlight(
        {
          fired: { version: "1.9.0", firedAt: now.toISOString() },
        },
        "1.9.0",
        "1.9.0",
        now,
      ),
    ).toBe(false);
  });
});

describe("startPiSelfUpdate", () => {
  const fakeSpawn = (() => ({
    on: () => undefined,
    unref: () => undefined,
  })) as never;

  it("records the fired version and history", async () => {
    const agentDir = await tempDir();
    expect(
      await startPiSelfUpdate(agentDir, "1.9.0", { spawnImpl: fakeSpawn }),
    ).toBe(true);
    const state = await readPiSelfUpdateState(agentDir);
    expect(state.fired?.version).toBe("1.9.0");
    const history = await readHistory(agentDir);
    expect(
      history.some((event) => event.action === "self-update-started"),
    ).toBe(true);
  });

  it("preserves the check timestamp when firing", async () => {
    const agentDir = await tempDir();
    await writePiSelfUpdateState(agentDir, {
      lastCheckedAt: "2026-12-21T09:00:00Z",
    });
    await startPiSelfUpdate(agentDir, "1.9.0", { spawnImpl: fakeSpawn });
    const state = await readPiSelfUpdateState(agentDir);
    expect(state.lastCheckedAt).toBe("2026-12-21T09:00:00Z");
  });
});

describe("buildSelfUpdateLauncherContent", () => {
  it("quotes every token and redirects output to the log", () => {
    const content = buildSelfUpdateLauncherContent(
      "C:/Program Files/node/node.exe",
      ["C:/pi/cli.js", "update"],
      "C:/logs/self-update.log",
    );
    expect(content).toContain('"C:/Program Files/node/node.exe"');
    expect(content).toContain('"update"');
    expect(content).toContain('>> "C:/logs/self-update.log" 2>&1');
  });

  it("starts with echo off", () => {
    const content = buildSelfUpdateLauncherContent("pi", ["update"], "log");
    expect(content.startsWith("@echo off")).toBe(true);
    expect(content.trimEnd().endsWith("2>&1")).toBe(true);
  });
});
