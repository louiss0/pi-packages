/**
 * Pi-free port of the path-resolution rules in Atuin 18.30.x
 * `crates/atuin-common/src/dirs.rs` and the shell expansion in
 * `crates/atuin-common/src/path/serde_with.rs`.
 *
 * Everything is pure: the caller injects the environment, home directory,
 * working directory, and an existence predicate so tests never touch the
 * real filesystem or process state.
 */

import { isAbsolute, join, resolve } from "node:path";

/** Host facts the resolvers need, injected for testability. */
export interface AtuinPathContext {
  /** Environment variables (upstream `atuin_common::env` reads). */
  env: Record<string, string | undefined>;
  /** User home directory, or `undefined` when it cannot be determined. */
  homeDir: string | undefined;
  /** Working directory used to anchor relative `ATUIN_CONFIG_DIR` values. */
  cwd: string;
  /** Filesystem existence check (`fs.existsSync` in production). */
  exists: (path: string) => boolean;
}

/** Config items that `ATUIN_CONFIG_DIR` relocates (`ATUIN_CONFIG_DIR_ITEMS`). */
const ATUIN_CONFIG_DIR_ITEMS = new Set(["config.toml", "server.toml"]);

function envNonempty(ctx: AtuinPathContext, name: string): string | undefined {
  const value = ctx.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** Upstream `var_abspath`: nonempty and absolute, else ignored. */
function envAbspath(ctx: AtuinPathContext, name: string): string | undefined {
  const value = envNonempty(ctx, name);
  return value !== undefined && isAbsolute(value) ? value : undefined;
}

function firstComponent(child: string): string {
  return child.split(/[\\/]/, 1)[0] ?? child;
}

/** Make `path` absolute against the working directory when it is relative. */
function absolutize(ctx: AtuinPathContext, path: string): string {
  return isAbsolute(path) ? path : resolve(ctx.cwd, path);
}

interface AtuinHome {
  path: string;
  /** True when `ATUIN_HOME` supplied the path (`AtuinHome::Set`). */
  fromEnv: boolean;
}

/** Upstream `try_atuin_home`: `ATUIN_HOME` must be an absolute path. */
function tryAtuinHome(ctx: AtuinPathContext): AtuinHome | undefined {
  const envHome = envAbspath(ctx, "ATUIN_HOME");
  if (envHome !== undefined) {
    return { path: envHome, fromEnv: true };
  }
  if (ctx.homeDir !== undefined && ctx.homeDir !== "") {
    return { path: join(ctx.homeDir, ".atuin"), fromEnv: false };
  }
  return undefined;
}

/** Upstream `legacy_config_dir`: `$XDG_CONFIG_HOME/atuin` or `~/.config/atuin`. */
function legacyConfigDir(ctx: AtuinPathContext): string | undefined {
  const xdg = envAbspath(ctx, "XDG_CONFIG_HOME");
  if (xdg !== undefined) {
    return join(xdg, "atuin");
  }
  return ctx.homeDir !== undefined && ctx.homeDir !== ""
    ? join(ctx.homeDir, ".config", "atuin")
    : undefined;
}

/** Upstream `legacy_data_dir`: `$XDG_DATA_HOME/atuin` or `~/.local/share/atuin`. */
function legacyDataDir(ctx: AtuinPathContext): string | undefined {
  const xdg = envAbspath(ctx, "XDG_DATA_HOME");
  if (xdg !== undefined) {
    return join(xdg, "atuin");
  }
  return ctx.homeDir !== undefined && ctx.homeDir !== ""
    ? join(ctx.homeDir, ".local", "share", "atuin")
    : undefined;
}

/**
 * Upstream `XdgDir::with_default` candidates for the legacy config dir:
 * the explicit XDG dir when set, plus the default `~/.config/atuin`.
 */
function legacyConfigDirCandidates(ctx: AtuinPathContext): string[] {
  const dirs: string[] = [];
  const xdg = envAbspath(ctx, "XDG_CONFIG_HOME");
  if (xdg !== undefined) {
    dirs.push(join(xdg, "atuin"));
  }
  if (ctx.homeDir !== undefined && ctx.homeDir !== "") {
    dirs.push(join(ctx.homeDir, ".config", "atuin"));
  }
  return dirs;
}

/** Same candidates for the legacy data dir. */
function legacyDataDirCandidates(ctx: AtuinPathContext): string[] {
  const dirs: string[] = [];
  const xdg = envAbspath(ctx, "XDG_DATA_HOME");
  if (xdg !== undefined) {
    dirs.push(join(xdg, "atuin"));
  }
  if (ctx.homeDir !== undefined && ctx.homeDir !== "") {
    dirs.push(join(ctx.homeDir, ".local", "share", "atuin"));
  }
  return dirs;
}

/**
 * Upstream `unconfigured_data_dir`: `$ATUIN_HOME/data`, falling back to the
 * legacy data dir only when `~/.atuin/data` does not exist and a legacy data
 * dir does.
 */
export function unconfiguredDataDir(ctx: AtuinPathContext): string | undefined {
  const home = tryAtuinHome(ctx);
  if (home === undefined) {
    return undefined;
  }
  if (home.fromEnv) {
    return join(home.path, "data");
  }
  const defaultData = join(home.path, "data");
  if (
    !ctx.exists(defaultData) &&
    legacyDataDirCandidates(ctx).some((d) => ctx.exists(d))
  ) {
    const legacy = legacyDataDir(ctx);
    if (legacy !== undefined) {
      return legacy;
    }
  }
  return defaultData;
}

/**
 * Upstream `config_path` for the config items this package resolves
 * (`config.toml`; `server.toml` follows the identical rule). `child` may be a
 * nested relative path; resolution is governed by its top-level component.
 * Theme-specific branches are intentionally omitted — this package never
 * resolves theme paths.
 *
 * Returns `undefined` only when no home directory can be determined and no
 * environment override applies (upstream panics in that case).
 */
export function configPath(
  ctx: AtuinPathContext,
  child: string,
): string | undefined {
  const top = firstComponent(child);
  const isConfigItem = ATUIN_CONFIG_DIR_ITEMS.has(top);

  const configDirEnv = isConfigItem
    ? envNonempty(ctx, "ATUIN_CONFIG_DIR")
    : undefined;
  if (configDirEnv !== undefined) {
    return absolutize(ctx, join(configDirEnv, child));
  }

  const home = tryAtuinHome(ctx);
  if (home?.fromEnv === true) {
    return join(home.path, child);
  }

  const atuinHomeDir = home?.path;
  const defaultChild =
    atuinHomeDir === undefined ? undefined : join(atuinHomeDir, child);

  // `~/.atuin/<top>` exists: the whole child resolves under `~/.atuin`.
  if (atuinHomeDir !== undefined && ctx.exists(join(atuinHomeDir, top))) {
    return defaultChild;
  }

  // The legacy config dir wins when it already holds the top-level item.
  const legacy = legacyConfigDir(ctx);
  if (legacy !== undefined && ctx.exists(join(legacy, top))) {
    return join(legacy, child);
  }

  // An autogenerated item (`config.toml`/`server.toml`) present in the
  // *default* `~/.config/atuin` — even when `XDG_CONFIG_HOME` points
  // elsewhere — resolves through the effective legacy dir so a new file is
  // not created where it would shadow the existing one.
  const defaultLegacy =
    ctx.homeDir !== undefined && ctx.homeDir !== ""
      ? join(ctx.homeDir, ".config", "atuin")
      : undefined;
  if (
    isConfigItem &&
    legacy !== undefined &&
    defaultLegacy !== undefined &&
    ctx.exists(join(defaultLegacy, top))
  ) {
    return join(legacy, child);
  }

  return defaultChild;
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * Upstream `shadowed_legacy_config`: a legacy `config.toml` hidden because
 * `~/.atuin/config.toml` exists. Suppressed when `ATUIN_CONFIG_DIR` or
 * `ATUIN_HOME` selects the config on purpose.
 */
export function shadowedLegacyConfig(
  ctx: AtuinPathContext,
): string | undefined {
  if (envNonempty(ctx, "ATUIN_CONFIG_DIR") !== undefined) {
    return undefined;
  }
  const home = tryAtuinHome(ctx);
  if (home === undefined || home.fromEnv || ctx.homeDir === undefined) {
    return undefined;
  }
  const defaultConfig = join(home.path, "config.toml");
  if (!ctx.exists(defaultConfig)) {
    return undefined;
  }
  return legacyConfigDirCandidates(ctx)
    .map((dir) => join(dir, "config.toml"))
    .find(
      (candidate) =>
        ctx.exists(candidate) && !samePath(candidate, defaultConfig),
    );
}

/**
 * Upstream `shadowed_legacy_data_dir`: a legacy data dir hidden because the
 * effective `data_dir` is the default `~/.atuin/data`. Suppressed when
 * `ATUIN_HOME` is set or `data_dir` points elsewhere on purpose.
 */
export function shadowedLegacyDataDir(
  ctx: AtuinPathContext,
  configuredDataDir: string,
): string | undefined {
  const home = tryAtuinHome(ctx);
  if (home === undefined || home.fromEnv || ctx.homeDir === undefined) {
    return undefined;
  }
  const defaultData = join(home.path, "data");
  if (!samePath(configuredDataDir, defaultData) || !ctx.exists(defaultData)) {
    return undefined;
  }
  return legacyDataDirCandidates(ctx).find(
    (dir) => ctx.exists(dir) && !samePath(dir, defaultData),
  );
}

export interface ShellExpansion {
  /** The expanded value, or the raw input when expansion was incomplete. */
  value: string;
  /**
   * False when an unset variable was referenced: upstream keeps the raw,
   * unexpanded string in that case (`ExpandError::Variable` deserializes to
   * the literal).
   */
  complete: boolean;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * Upstream `ShellExpanded::expand` for path settings: `$$` escapes to `$`,
 * a leading `~` expands to the home directory, and `$VAR`/`${VAR}` read the
 * process environment. An unset variable leaves the whole value unexpanded.
 */
export function expandShellPath(
  raw: string,
  ctx: AtuinPathContext,
): ShellExpansion {
  const home = ctx.homeDir;
  let out = "";
  let i = 0;
  const complete = true;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "$") {
      if (raw[i + 1] === "$") {
        out += "$";
        i += 2;
        continue;
      }
      let name: string | undefined;
      let end = i + 1;
      if (raw[i + 1] === "{") {
        const close = raw.indexOf("}", i + 2);
        if (close !== -1) {
          name = raw.slice(i + 2, close);
          end = close + 1;
        }
      } else {
        const match = ENV_NAME.exec(raw.slice(i + 1));
        if (match !== null) {
          name = match[0];
          end = i + 1 + match[0].length;
        }
      }
      if (name !== undefined && name !== "") {
        const value = ctx.env[name];
        if (value === undefined) {
          // Upstream keeps the entire raw string on an unset variable.
          return { value: raw, complete: false };
        }
        out += value;
        i = end;
        continue;
      }
      out += "$";
      i += 1;
      continue;
    }
    if (ch === "~" && i === 0) {
      if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
        if (home !== undefined && home !== "") {
          out += home + raw.slice(1);
          i = raw.length;
          continue;
        }
      }
      // `~user` forms and missing home stay literal.
      out += "~";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return { value: out, complete };
}

export interface ResolvedPathSetting {
  /** Absolute path, or `undefined` when the raw value was empty. */
  path: string | undefined;
  /** False when expansion hit an unset variable (value kept literal). */
  complete: boolean;
}

/**
 * Resolve a `RelativeTo<ConfigDir>` path setting: shell-expand, then resolve
 * relatives against the config file's directory.
 */
export function resolvePathSetting(
  raw: string | undefined,
  ctx: AtuinPathContext,
  configDir: string,
): ResolvedPathSetting {
  if (raw === undefined || raw === "") {
    return { path: undefined, complete: true };
  }
  const expanded = expandShellPath(raw, ctx);
  const value = expanded.value;
  if (value === "") {
    return { path: undefined, complete: expanded.complete };
  }
  return {
    path: isAbsolute(value) ? value : resolve(configDir, value),
    complete: expanded.complete,
  };
}
