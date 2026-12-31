import { describe, expect, it } from "vitest";

import { baseSnapshot } from "../../test/snapshot-fixture";
import { renderAtuinStatus, renderAtuinStatusText } from "./render";

describe("renderAtuinStatus", () => {
  it("renders every status section", () => {
    const text = renderAtuinStatusText(baseSnapshot());
    expect(text).toContain("Atuin 18.30.x");
    expect(text).toContain("Sync:     https://api.atuin.sh");
    expect(text).toContain("protocol hub");
    expect(text).toContain("Auth:     hub · logged in · host h1");
    expect(text).toContain("Key:      present");
    expect(text).toContain("Backend:  auto → direct");
    expect(text).toContain("Daemon:   disabled · not-running");
    expect(text).toContain("history");
    expect(text).toContain("compatible");
    expect(text).toContain("schema v20261220000000 (13 migrations)");
    expect(text).toContain("records");
    expect(text).toContain("missing");
    expect(text).toContain("meta");
    expect(text).toContain("unknown");
    expect(text).toContain("write-incompatible");
  });

  it("surfaces warnings and env notes", () => {
    const snapshot = baseSnapshot({
      warnings: ["legacy config /x is shadowed"],
      environment: {
        atuinHome: true,
        atuinConfigDir: false,
        xdgConfigHome: false,
        xdgDataHome: false,
        secrets: { session: true, apiToken: false, encryptionKey: false },
      },
      config: {
        ...baseSnapshot().config,
        envOverrides: ["ATUIN_SYNC_ADDRESS"],
        parseError: "config.toml parse failed: boom",
      },
    });
    const lines = renderAtuinStatus(snapshot);
    const text = lines.join("\n");
    expect(text).toContain("ATUIN_SESSION set");
    expect(text).toContain("ATUIN_SYNC_ADDRESS");
    expect(text).toContain("config.toml parse failed: boom");
    expect(text).toContain("- legacy config /x is shadowed");
  });

  it("surfaces secrets_filter = false and filter counts", () => {
    const snapshot = baseSnapshot();
    snapshot.config.secretsFilter = false;
    snapshot.config.historyFilterCount = 2;
    snapshot.config.extraHeaderCount = 1;
    const text = renderAtuinStatusText(snapshot);
    expect(text).toContain("secrets_filter off");
    expect(text).toContain("history 2");
    expect(text).toContain("extra headers 1");
  });
});
