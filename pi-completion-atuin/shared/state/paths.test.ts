import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  configPath,
  expandShellPath,
  resolvePathSetting,
  shadowedLegacyConfig,
  shadowedLegacyDataDir,
  unconfiguredDataDir,
  type AtuinPathContext,
} from "./paths";

// `resolve` anchors the fake home/cwd to an absolute path on every platform.
const HOME = resolve("/home/user");
const CWD = resolve("/cwd");
const CFG = resolve("/cfg");

interface CtxOverrides {
  env?: Record<string, string | undefined>;
  files?: string[];
  homeDir?: string;
  cwd?: string;
}

function makeCtx(overrides: CtxOverrides = {}): AtuinPathContext {
  const files = new Set<string>(overrides.files ?? []);
  return {
    env: { ...overrides.env },
    homeDir: overrides.homeDir ?? HOME,
    cwd: overrides.cwd ?? CWD,
    exists: (path) => files.has(path),
  };
}

const p = (...parts: string[]) => join(HOME, ...parts);

describe("unconfiguredDataDir", () => {
  it("defaults to ~/.atuin/data on a fresh install", () => {
    expect(unconfiguredDataDir(makeCtx())).toBe(p(".atuin", "data"));
  });

  it("honors an absolute ATUIN_HOME", () => {
    const atuinHome = resolve("/profiles/work");
    const ctx = makeCtx({ env: { ATUIN_HOME: atuinHome } });
    expect(unconfiguredDataDir(ctx)).toBe(join(atuinHome, "data"));
  });

  it("ignores a relative ATUIN_HOME like upstream var_abspath", () => {
    const ctx = makeCtx({ env: { ATUIN_HOME: "relative/dir" } });
    expect(unconfiguredDataDir(ctx)).toBe(p(".atuin", "data"));
  });

  it("ignores an empty ATUIN_HOME", () => {
    const ctx = makeCtx({ env: { ATUIN_HOME: "" } });
    expect(unconfiguredDataDir(ctx)).toBe(p(".atuin", "data"));
  });

  it("falls back to the legacy data dir when only it exists", () => {
    const xdg = resolve("/xdg/data");
    const legacy = join(xdg, "atuin");
    const ctx = makeCtx({
      env: { XDG_DATA_HOME: xdg },
      files: [legacy],
    });
    expect(unconfiguredDataDir(ctx)).toBe(legacy);
  });

  it("falls back to ~/.local/share/atuin when XDG_DATA_HOME is unset", () => {
    const legacy = p(".local", "share", "atuin");
    const ctx = makeCtx({ files: [legacy] });
    expect(unconfiguredDataDir(ctx)).toBe(legacy);
  });

  it("prefers ~/.atuin/data once it exists even if legacy also exists", () => {
    const ctx = makeCtx({
      files: [p(".atuin", "data"), p(".local", "share", "atuin")],
    });
    expect(unconfiguredDataDir(ctx)).toBe(p(".atuin", "data"));
  });
});

describe("configPath", () => {
  it("prefers ATUIN_CONFIG_DIR for config.toml", () => {
    const atuinHome = resolve("/profiles/work");
    const configDir = resolve("/etc/atuin");
    const ctx = makeCtx({
      env: { ATUIN_CONFIG_DIR: configDir, ATUIN_HOME: atuinHome },
    });
    expect(configPath(ctx, "config.toml")).toBe(join(configDir, "config.toml"));
  });

  it("resolves a relative ATUIN_CONFIG_DIR against the working directory", () => {
    const ctx = makeCtx({ env: { ATUIN_CONFIG_DIR: "cfg" } });
    expect(configPath(ctx, "config.toml")).toBe(
      resolve(CWD, "cfg", "config.toml"),
    );
  });

  it("does not apply ATUIN_CONFIG_DIR to non-config items", () => {
    const ctx = makeCtx({ env: { ATUIN_CONFIG_DIR: resolve("/etc/atuin") } });
    expect(configPath(ctx, "themes/dark.toml")).toBe(
      join(p(".atuin"), "themes", "dark.toml"),
    );
  });

  it("uses ATUIN_HOME for every config item when set", () => {
    const atuinHome = resolve("/profiles/work");
    const ctx = makeCtx({ env: { ATUIN_HOME: atuinHome } });
    expect(configPath(ctx, "config.toml")).toBe(join(atuinHome, "config.toml"));
  });

  it("keeps config.toml under ~/.atuin once it exists there", () => {
    const ctx = makeCtx({ files: [p(".atuin", "config.toml")] });
    expect(configPath(ctx, "config.toml")).toBe(p(".atuin", "config.toml"));
  });

  it("uses the legacy config dir when it holds config.toml", () => {
    const xdg = resolve("/xdg/config");
    const legacy = join(xdg, "atuin");
    const ctx = makeCtx({
      env: { XDG_CONFIG_HOME: xdg },
      files: [join(legacy, "config.toml")],
    });
    expect(configPath(ctx, "config.toml")).toBe(join(legacy, "config.toml"));
  });

  it("avoids shadowing a default ~/.config/atuin config behind a redirected XDG dir", () => {
    // XDG_CONFIG_HOME points at /xdg/config, but only ~/.config/atuin has the file.
    const xdg = resolve("/xdg/config");
    const ctx = makeCtx({
      env: { XDG_CONFIG_HOME: xdg },
      files: [p(".config", "atuin", "config.toml")],
    });
    // Upstream returns the *effective* legacy dir so the file lands where
    // future invocations look.
    expect(configPath(ctx, "config.toml")).toBe(
      join(xdg, "atuin", "config.toml"),
    );
  });

  it("defaults a fresh install to ~/.atuin/config.toml", () => {
    expect(configPath(makeCtx(), "config.toml")).toBe(
      p(".atuin", "config.toml"),
    );
  });
});

describe("shadowedLegacyConfig", () => {
  it("reports a legacy config hidden by ~/.atuin/config.toml", () => {
    const ctx = makeCtx({
      files: [p(".atuin", "config.toml"), p(".config", "atuin", "config.toml")],
    });
    expect(shadowedLegacyConfig(ctx)).toBe(
      p(".config", "atuin", "config.toml"),
    );
  });

  it("is suppressed by ATUIN_CONFIG_DIR and ATUIN_HOME", () => {
    const files = [
      p(".atuin", "config.toml"),
      p(".config", "atuin", "config.toml"),
    ];
    expect(
      shadowedLegacyConfig(
        makeCtx({ env: { ATUIN_CONFIG_DIR: resolve("/x") }, files }),
      ),
    ).toBeUndefined();
    expect(
      shadowedLegacyConfig(
        makeCtx({ env: { ATUIN_HOME: resolve("/h") }, files }),
      ),
    ).toBeUndefined();
  });
});

describe("shadowedLegacyDataDir", () => {
  it("reports a legacy data dir hidden by ~/.atuin/data", () => {
    const legacy = p(".local", "share", "atuin");
    const ctx = makeCtx({ files: [p(".atuin", "data"), legacy] });
    expect(shadowedLegacyDataDir(ctx, p(".atuin", "data"))).toBe(legacy);
  });

  it("is suppressed when data_dir is customized or ATUIN_HOME is set", () => {
    const files = [p(".atuin", "data"), p(".local", "share", "atuin")];
    expect(
      shadowedLegacyDataDir(makeCtx({ files }), resolve("/custom/data")),
    ).toBeUndefined();
    expect(
      shadowedLegacyDataDir(
        makeCtx({ env: { ATUIN_HOME: resolve("/h") }, files }),
        p(".atuin", "data"),
      ),
    ).toBeUndefined();
  });
});

describe("expandShellPath", () => {
  const ctx = makeCtx({ env: { CUSTOM: resolve("/opt/x") } });

  it("expands a leading tilde", () => {
    // The `/` suffix is preserved literally, matching upstream shellexpand.
    expect(expandShellPath("~/atuin.sock", ctx)).toEqual({
      value: `${HOME}/atuin.sock`,
      complete: true,
    });
  });

  it("expands $VAR and ${VAR}", () => {
    const custom = resolve("/opt/x");
    expect(expandShellPath("$CUSTOM/db", ctx).value).toBe(`${custom}/db`);
    expect(expandShellPath("${CUSTOM}/db", ctx).value).toBe(`${custom}/db`);
  });

  it("keeps the raw value when a variable is unset", () => {
    expect(expandShellPath("$UNSET/db", ctx)).toEqual({
      value: "$UNSET/db",
      complete: false,
    });
  });

  it("treats $$ as an escaped dollar", () => {
    expect(expandShellPath("a$$b", ctx).value).toBe("a$b");
  });

  it("only expands tilde at the start", () => {
    expect(expandShellPath("a/~", ctx).value).toBe("a/~");
  });
});

describe("resolvePathSetting", () => {
  it("returns undefined for empty or missing values", () => {
    expect(resolvePathSetting(undefined, makeCtx(), CFG).path).toBeUndefined();
    expect(resolvePathSetting("", makeCtx(), CFG).path).toBeUndefined();
  });

  it("keeps absolute paths and resolves relatives against the config dir", () => {
    const ctx = makeCtx();
    const abs = resolve("/abs/db");
    expect(resolvePathSetting(abs, ctx, CFG).path).toBe(abs);
    expect(resolvePathSetting("data/history.db", ctx, CFG).path).toBe(
      join(CFG, "data", "history.db"),
    );
  });
});
