import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { inspectConfig } from "./config";
import type { AtuinPathContext } from "./paths";

const HOME = resolve("/home/user");
const CONFIG_DIR = join(HOME, ".atuin");
const CONFIG_FILE = join(CONFIG_DIR, "config.toml");
const UNCONFIGURED_DATA = join(HOME, ".atuin", "data");

interface CtxOverrides {
  env?: Record<string, string | undefined>;
  files?: string[];
  texts?: Record<string, string>;
  homeDir?: string;
  cwd?: string;
}

function makeCtx(overrides: CtxOverrides = {}): {
  ctx: AtuinPathContext;
  configFile: string;
  configDir: string;
} {
  const files = new Set<string>(overrides.files ?? []);
  const texts = overrides.texts ?? {};
  return {
    configFile: CONFIG_FILE,
    configDir: CONFIG_DIR,
    ctx: {
      env: { ...overrides.env },
      homeDir: overrides.homeDir ?? HOME,
      cwd: overrides.cwd ?? resolve("/cwd"),
      exists: (path) => files.has(path) || path in texts,
      // readText is supplied separately below
    } as AtuinPathContext,
  };
}

function inspect(
  overrides: CtxOverrides = {},
  unconfiguredDataDir = UNCONFIGURED_DATA,
) {
  const { ctx, configFile, configDir } = makeCtx(overrides);
  const texts = overrides.texts ?? {};
  return inspectConfig({
    configFile,
    configDir,
    unconfiguredDataDir,
    ctx,
    readText: (path) => texts[path],
  });
}

describe("inspectConfig defaults", () => {
  it("returns upstream defaults when no config file exists", () => {
    const result = inspect();
    expect(result.configFileExists).toBe(false);
    expect(result.parseError).toBeUndefined();
    expect(result.syncAddress).toBe("https://api.atuin.sh");
    expect(result.protocol).toBe("hub"); // official address + auto
    expect(result.officialServer).toBe(true);
    expect(result.syncProtocol).toBe("auto");
    expect(result.syncMode).toBe("full");
    expect(result.autoSync).toBe(true);
    expect(result.storeFailed).toBe(true);
    expect(result.secretsFilter).toBe(true);
    expect(result.daemonEnabled).toBe(false);
    expect(result.daemonTcpPort).toBe(8889);
    expect(result.dataDir).toBe(UNCONFIGURED_DATA);
    expect(result.dataDirSource).toBe("default");
    expect(result.dbPath).toEqual({
      kind: "file",
      path: join(UNCONFIGURED_DATA, "history.db"),
    });
    expect(result.recordStorePath).toEqual({
      kind: "file",
      path: join(UNCONFIGURED_DATA, "records.db"),
    });
    expect(result.keyPath).toBe(join(UNCONFIGURED_DATA, "key"));
    expect(result.metaDbPath).toBe(join(UNCONFIGURED_DATA, "meta.db"));
    expect(result.daemonPidfilePath).toBe(
      join(UNCONFIGURED_DATA, "atuin-daemon.pid"),
    );
    expect(result.envOverrides).toEqual([]);
  });
});

describe("inspectConfig file parsing", () => {
  it("reads sync, daemon, and filter settings from config.toml", () => {
    const result = inspect({
      texts: {
        [CONFIG_FILE]: [
          'sync_address = "https://sync.example.com"',
          'sync_protocol = "legacy"',
          "auto_sync = false",
          'sync_frequency = "10m"',
          'history_filter = ["^secret", "^token"]',
          'cwd_filter = ["^/tmp"]',
          "",
          "[sync]",
          'mode = "upload"',
          "",
          "[daemon]",
          "enabled = true",
          "autostart = true",
          "tcp_port = 9999",
          'sync_frequency = "1m"',
          "",
          "[extra_headers]",
          '"X-Team" = "blue"',
        ].join("\n"),
      },
      files: [CONFIG_FILE],
    });
    expect(result.configFileExists).toBe(true);
    expect(result.syncAddress).toBe("https://sync.example.com");
    expect(result.syncProtocol).toBe("legacy");
    expect(result.protocol).toBe("legacy");
    expect(result.officialServer).toBe(false);
    expect(result.autoSync).toBe(false);
    expect(result.syncFrequency).toBe("10m");
    expect(result.syncMode).toBe("upload");
    expect(result.daemonEnabled).toBe(true);
    expect(result.daemonAutostart).toBe(true);
    expect(result.daemonTcpPort).toBe(9999);
    expect(result.daemonSyncFrequency).toBe("1m");
    expect(result.historyFilterCount).toBe(2);
    expect(result.cwdFilterCount).toBe(1);
    expect(result.extraHeaderCount).toBe(1);
    expect(result.warnings).toEqual([]);
  });

  it("infers hub protocol for official hub.atuin.sh under auto", () => {
    const result = inspect({
      texts: { [CONFIG_FILE]: 'sync_address = "https://hub.atuin.sh"' },
      files: [CONFIG_FILE],
    });
    expect(result.protocol).toBe("hub");
    expect(result.officialServer).toBe(true);
  });

  it("infers legacy protocol for a custom server under auto", () => {
    const result = inspect({
      texts: { [CONFIG_FILE]: 'sync_address = "https://sync.example.com"' },
      files: [CONFIG_FILE],
    });
    expect(result.protocol).toBe("legacy");
    expect(result.officialServer).toBe(false);
  });

  it("resolves data_dir and relative path settings against the config dir", () => {
    const result = inspect({
      texts: {
        [CONFIG_FILE]: [
          'data_dir = "store"',
          'db_path = "custom/history.db"',
          'key_path = "/abs/keys/atuin-key"',
        ].join("\n"),
      },
      files: [CONFIG_FILE],
    });
    const expectedData = resolve(CONFIG_DIR, "store");
    expect(result.dataDir).toBe(expectedData);
    expect(result.dataDirSource).toBe("config");
    // db_path is explicitly set → resolved vs config dir, not data_dir.
    expect(result.dbPath).toEqual({
      kind: "file",
      path: resolve(CONFIG_DIR, "custom", "history.db"),
    });
    // Unset path settings default under the *effective* data_dir.
    expect(result.keyPath).toBe("/abs/keys/atuin-key");
    expect(result.metaDbPath).toBe(join(expectedData, "meta.db"));
  });

  it("takes :memory: and file: URIs as written for DbLocation settings", () => {
    const result = inspect({
      texts: {
        [CONFIG_FILE]: [
          'db_path = ":memory:"',
          'record_store_path = "file:memdb?mode=memory"',
        ].join("\n"),
      },
      files: [CONFIG_FILE],
    });
    expect(result.dbPath).toEqual({ kind: "memory" });
    expect(result.recordStorePath).toEqual({
      kind: "uri",
      value: "file:memdb?mode=memory",
    });
  });

  it("falls back to defaults for empty path settings", () => {
    const result = inspect({
      texts: { [CONFIG_FILE]: 'db_path = ""\nkey_path = ""' },
      files: [CONFIG_FILE],
    });
    expect(result.dbPath).toEqual({
      kind: "file",
      path: join(UNCONFIGURED_DATA, "history.db"),
    });
    expect(result.keyPath).toBe(join(UNCONFIGURED_DATA, "key"));
  });

  it("reports a parse error and still returns defaults/env", () => {
    const result = inspect({
      texts: { [CONFIG_FILE]: "this is = = not toml [[[" },
      files: [CONFIG_FILE],
      env: { ATUIN_SYNC_ADDRESS: "https://env.example.com" },
    });
    expect(result.configFileExists).toBe(true);
    expect(result.parseError).toBeDefined();
    expect(result.syncAddress).toBe("https://env.example.com");
    expect(result.protocol).toBe("legacy");
  });

  it("warns on invalid enum values instead of failing", () => {
    const result = inspect({
      texts: {
        [CONFIG_FILE]:
          'sync_protocol = "carrier-pigeon"\nsync.mode = "sideways"',
      },
      files: [CONFIG_FILE],
    });
    expect(result.syncProtocol).toBe("unknown");
    expect(result.protocol).toBe("unknown");
    expect(result.syncMode).toBe("sideways");
    expect(result.warnings.some((w) => w.includes("sync_protocol"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("sync.mode"))).toBe(true);
  });
});

describe("inspectConfig env overrides", () => {
  it("layers ATUIN_* vars like upstream's Environment source", () => {
    const result = inspect({
      env: {
        ATUIN_SYNC_ADDRESS: "https://env.example.com",
        ATUIN_SYNC__MODE: "download",
        ATUIN_DAEMON__ENABLED: "true",
        ATUIN_DAEMON__TCP_PORT: "7777",
        ATUIN_AUTO_SYNC: "false",
        ATUIN_DATA_DIR: resolve("/env/data"),
      },
    });
    expect(result.syncAddress).toBe("https://env.example.com");
    expect(result.syncMode).toBe("download");
    expect(result.daemonEnabled).toBe(true);
    expect(result.daemonTcpPort).toBe(7777);
    expect(result.autoSync).toBe(false);
    expect(result.dataDir).toBe(resolve("/env/data"));
    expect(result.dataDirSource).toBe("environment");
    expect(result.dbPath).toEqual({
      kind: "file",
      path: join(resolve("/env/data"), "history.db"),
    });
    expect(result.envOverrides).toEqual([
      "ATUIN_AUTO_SYNC",
      "ATUIN_DAEMON__ENABLED",
      "ATUIN_DAEMON__TCP_PORT",
      "ATUIN_DATA_DIR",
      "ATUIN_SYNC_ADDRESS",
      "ATUIN_SYNC__MODE",
    ]);
  });

  it("lets env override the config file", () => {
    const result = inspect({
      texts: {
        [CONFIG_FILE]:
          'sync_address = "https://file.example.com"\nauto_sync = true',
      },
      files: [CONFIG_FILE],
      env: { ATUIN_SYNC_ADDRESS: "https://env.example.com" },
    });
    expect(result.syncAddress).toBe("https://env.example.com");
    expect(result.autoSync).toBe(true);
  });

  it("excludes session/path/secret env vars from override names", () => {
    const result = inspect({
      env: {
        ATUIN_SESSION: "sess",
        ATUIN_API_TOKEN: "tok",
        ATUIN_ENCRYPTION_KEY: "key",
        ATUIN_HOME: resolve("/h"),
        ATUIN_SYNC_ADDRESS: "https://env.example.com",
      },
    });
    expect(result.envOverrides).toEqual(["ATUIN_SYNC_ADDRESS"]);
  });

  it("keeps unexpanded values literal and warns, like upstream", () => {
    const result = inspect({
      texts: { [CONFIG_FILE]: 'db_path = "$MISSING_VAR/history.db"' },
      files: [CONFIG_FILE],
    });
    expect(result.dbPath).toEqual({
      kind: "file",
      path: resolve(CONFIG_DIR, "$MISSING_VAR/history.db"),
    });
    expect(result.warnings.some((w) => w.includes("db_path"))).toBe(true);
  });
});
