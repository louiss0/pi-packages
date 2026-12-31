/**
 * Pi-free port of the effective-config layer in Atuin 18.30.x
 * `crates/atuin-client/src/settings.rs` — but read-only and tolerant:
 *
 * - `config.toml` is parsed with a real TOML parser (`smol-toml`).
 * - `ATUIN_*` environment variables layer on top exactly like upstream's
 *   `Environment::with_prefix("atuin").prefix_separator("_").separator("__")`:
 *   `ATUIN_SYNC_ADDRESS` maps to the flat `sync_address` key,
 *   `ATUIN_SYNC__MODE` to `sync.mode`, and so on.
 * - Path settings (`data_dir`, `db_path`, `record_store_path`, `key_path`,
 *   `meta.db_path`, `daemon.*_path`) shell-expand and resolve relative to the
 *   config file's directory, mirroring `RelativeTo<ConfigDir>` +
 *   `with_lenient_paths` (empty values fall back to defaults).
 * - `db_path`/`record_store_path` are `DbLocation`s: `:memory:` or a
 *   `sqlite:`/`file:` URI is taken as written, anything else is a file path.
 *
 * Unlike upstream, a malformed config does not abort inspection: the parse
 * failure is reported and defaults/env are used, matching the "unknown state
 * must be visible, not fatal" requirement of the status surface.
 */

import { isAbsolute, join, resolve } from "node:path";

import { parse as parseToml, type TomlTable } from "smol-toml";

import {
  expandShellPath,
  resolvePathSetting,
  type AtuinPathContext,
} from "./paths";
import type {
  AtuinConfigInspection,
  AtuinDbLocation,
  AtuinEffectiveProtocol,
} from "./types";

const DEFAULT_SYNC_ADDRESS = "https://api.atuin.sh";
const DEFAULT_HUB_ADDRESS = "https://hub.atuin.sh";

/**
 * `ATUIN_*` variables that upstream reads through dedicated env accessors
 * (path resolution, session, secrets) rather than as config overrides. They
 * are excluded from the settings-override map for the same reason upstream's
 * unknown-key reporting excludes env-only keys.
 */
const NON_SETTING_ENV_VARS = new Set([
  "ATUIN_HOME",
  "ATUIN_CONFIG_DIR",
  "ATUIN_THEME_DIR",
  "ATUIN_SESSION",
  "ATUIN_API_TOKEN",
  "ATUIN_ENCRYPTION_KEY",
  "ATUIN_TEST_LOCAL_TIMEOUT",
]);

const SYNC_PROTOCOLS = new Set(["auto", "hub", "legacy"]);
const SYNC_MODES = new Set(["full", "upload", "download", "off"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Look up a dotted setting key (`"sync.mode"`) in a merged config object.
 * Handles both nested tables and literal dotted TOML keys.
 */
function getSetting(table: Record<string, unknown>, dotted: string): unknown {
  const direct = table[dotted];
  if (direct !== undefined) {
    return direct;
  }
  let node: unknown = table;
  for (const part of dotted.split(".")) {
    if (!isRecord(node)) {
      return undefined;
    }
    node = node[part];
  }
  return node;
}

function hasSetting(table: Record<string, unknown>, dotted: string): boolean {
  return getSetting(table, dotted) !== undefined;
}

/**
 * Build the nested override object upstream's `Environment` source produces:
 * strip `ATUIN_`, split on `__` for nesting, lowercase each segment.
 * `ATUIN_DAEMON__SOCKET_PATH` → `{ daemon: { socket_path: "…" } }`.
 */
function envOverrideObject(env: Record<string, string | undefined>): {
  object: Record<string, unknown>;
  names: string[];
} {
  const object: Record<string, unknown> = {};
  const names: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (!upper.startsWith("ATUIN_") || NON_SETTING_ENV_VARS.has(upper)) {
      continue;
    }
    const rest = upper.slice("ATUIN_".length);
    if (rest === "") {
      continue;
    }
    const segments = rest.split("__").map((segment) => segment.toLowerCase());
    let node = object;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      if (segment === undefined) {
        break;
      }
      const existing = node[segment];
      if (!isRecord(existing)) {
        node[segment] = {};
      }
      node = node[segment] as Record<string, unknown>;
    }
    const leaf = segments[segments.length - 1];
    if (leaf !== undefined) {
      node[leaf] = value;
      names.push(upper);
    }
  }
  names.sort();
  return { object, names };
}

/** Deep-merge `over` onto `base`; `over` wins at leaves (env over file). */
function mergeConfig(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const existing = out[key];
    out[key] =
      isRecord(existing) && isRecord(value)
        ? mergeConfig(existing, value)
        : value;
  }
  return out;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return undefined;
}

function asInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return Number.parseInt(value, 10);
  }
  return undefined;
}

function asFloat(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asStringList(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value as string[];
  }
  return undefined;
}

/**
 * Resolve a `DbLocation` setting. The URI check runs on the shell-expanded
 * text — the same order as upstream's `RelativeTo<ConfigDir>` impl for
 * `DbLocation` — then non-URI values resolve like any path setting.
 */
function resolveDbLocation(
  raw: string | undefined,
  ctx: AtuinPathContext,
  configDir: string,
  fallbackFile: string,
): { location: AtuinDbLocation; complete: boolean } {
  if (raw === undefined || raw === "") {
    return { location: { kind: "file", path: fallbackFile }, complete: true };
  }
  const expanded = expandShellPath(raw, ctx);
  const value = expanded.value;
  if (value === "") {
    return { location: { kind: "file", path: fallbackFile }, complete: true };
  }
  if (value === ":memory:") {
    return { location: { kind: "memory" }, complete: expanded.complete };
  }
  if (value.startsWith("sqlite:") || value.startsWith("file:")) {
    return { location: { kind: "uri", value }, complete: expanded.complete };
  }
  return {
    location: {
      kind: "file",
      path: isAbsolute(value) ? value : resolve(configDir, value),
    },
    complete: expanded.complete,
  };
}

export interface InspectConfigInput {
  /** Resolved `config.toml` path (from `configPath`). */
  configFile: string;
  /** Config directory — parent of `configFile` — for relative path settings. */
  configDir: string;
  /** Upstream `unconfigured_data_dir` result, used when `data_dir` is unset. */
  unconfiguredDataDir: string;
  ctx: AtuinPathContext;
  /** Reads a file as UTF-8 text; `undefined` when missing or unreadable. */
  readText: (path: string) => string | undefined;
}

/**
 * Inspect the effective Atuin configuration. Never throws on bad input —
 * problems land in `warnings`/`parseError` so status can still render.
 */
export function inspectConfig(
  input: InspectConfigInput,
): AtuinConfigInspection {
  const { configFile, configDir, unconfiguredDataDir, ctx, readText } = input;
  const warnings: string[] = [];

  const exists = ctx.exists(configFile);
  let fileTable: Record<string, unknown> = {};
  let parseError: string | undefined;
  if (exists) {
    const text = readText(configFile);
    if (text === undefined) {
      parseError = "config.toml exists but could not be read";
    } else {
      try {
        fileTable = parseToml(text) as TomlTable as Record<string, unknown>;
      } catch (error) {
        parseError = `config.toml parse failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  const { object: envObject, names: envOverrides } = envOverrideObject(ctx.env);
  const merged = mergeConfig(fileTable, envObject);

  // -- data_dir ----------------------------------------------------------
  // Upstream resolves `data_dir` from file+env only (before the other path
  // defaults exist), with empty values falling back to `unconfigured_data_dir`.
  const envHasDataDir = hasSetting(envObject, "data_dir");
  const fileHasDataDir = hasSetting(fileTable, "data_dir");
  const dataDirSetting = resolvePathSetting(
    asString(getSetting(merged, "data_dir")),
    ctx,
    configDir,
  );

  let dataDir: string;
  let dataDirSource: AtuinConfigInspection["dataDirSource"];
  if (envHasDataDir) {
    // An env value shadows the file even when empty (which then falls back).
    if (dataDirSetting.path !== undefined) {
      dataDir = dataDirSetting.path;
      dataDirSource = "environment";
    } else {
      dataDir = unconfiguredDataDir;
      dataDirSource = "default";
    }
  } else if (fileHasDataDir && dataDirSetting.path !== undefined) {
    dataDir = dataDirSetting.path;
    dataDirSource = "config";
  } else {
    dataDir = unconfiguredDataDir;
    dataDirSource = "default";
  }
  if (!dataDirSetting.complete) {
    warnings.push(
      "data_dir references an unset environment variable; upstream keeps the value unexpanded",
    );
  }

  // -- path settings -----------------------------------------------------
  const dbLocation = resolveDbLocation(
    asString(getSetting(merged, "db_path")),
    ctx,
    configDir,
    join(dataDir, "history.db"),
  );
  const recordLocation = resolveDbLocation(
    asString(getSetting(merged, "record_store_path")),
    ctx,
    configDir,
    join(dataDir, "records.db"),
  );
  const keySetting = resolvePathSetting(
    asString(getSetting(merged, "key_path")),
    ctx,
    configDir,
  );
  const metaSetting = resolvePathSetting(
    asString(getSetting(merged, "meta.db_path")),
    ctx,
    configDir,
  );
  const pidfileSetting = resolvePathSetting(
    asString(getSetting(merged, "daemon.pidfile_path")),
    ctx,
    configDir,
  );
  const socketSetting = resolvePathSetting(
    asString(getSetting(merged, "daemon.socket_path")),
    ctx,
    configDir,
  );

  for (const [name, complete] of [
    ["db_path", dbLocation.complete],
    ["record_store_path", recordLocation.complete],
    ["key_path", keySetting.complete],
    ["meta.db_path", metaSetting.complete],
    ["daemon.pidfile_path", pidfileSetting.complete],
    ["daemon.socket_path", socketSetting.complete],
  ] as const) {
    if (!complete) {
      warnings.push(
        `${name} references an unset environment variable; upstream keeps the value unexpanded`,
      );
    }
  }

  // -- scalar settings ---------------------------------------------------
  const readString = (key: string, fallback: string): string => {
    const raw = getSetting(merged, key);
    if (raw === undefined) {
      return fallback;
    }
    const value = asString(raw);
    if (value === undefined) {
      warnings.push(`${key} has an unexpected type; using the default`);
      return fallback;
    }
    return value;
  };

  const readBool = (key: string, fallback: boolean): boolean => {
    const raw = getSetting(merged, key);
    if (raw === undefined) {
      return fallback;
    }
    const value = asBool(raw);
    if (value === undefined) {
      warnings.push(`${key} has an unexpected type; using the default`);
      return fallback;
    }
    return value;
  };

  const readInt = (key: string, fallback: number): number => {
    const raw = getSetting(merged, key);
    if (raw === undefined) {
      return fallback;
    }
    const value = asInt(raw);
    if (value === undefined) {
      warnings.push(`${key} has an unexpected type; using the default`);
      return fallback;
    }
    return value;
  };

  const readCount = (key: string): number => {
    const raw = getSetting(merged, key);
    if (raw === undefined) {
      return 0;
    }
    const list = asStringList(raw);
    if (list === undefined) {
      warnings.push(`${key} has an unexpected type; ignored`);
      return 0;
    }
    return list.length;
  };

  // Like `readCount` but keeps the pattern strings: the history recording
  // path compiles them into the storage filter (counts alone cannot).
  const readStringList = (key: string): string[] => {
    const raw = getSetting(merged, key);
    if (raw === undefined) {
      return [];
    }
    const list = asStringList(raw);
    if (list === undefined) {
      warnings.push(`${key} has an unexpected type; ignored`);
      return [];
    }
    return list;
  };

  const readFloat = (key: string, fallback: number): number => {
    const raw = getSetting(merged, key);
    if (raw === undefined) {
      return fallback;
    }
    const value = asFloat(raw);
    if (value === undefined) {
      warnings.push(`${key} has an unexpected type; using the default`);
      return fallback;
    }
    return value;
  };

  const syncAddress = readString("sync_address", DEFAULT_SYNC_ADDRESS);
  let syncAddressValid = true;
  let officialServer = false;
  try {
    const origin = new URL(syncAddress).origin;
    officialServer =
      origin === new URL(DEFAULT_SYNC_ADDRESS).origin ||
      origin === new URL(DEFAULT_HUB_ADDRESS).origin;
  } catch {
    syncAddressValid = false;
    warnings.push(`sync_address "${syncAddress}" is not a valid URL`);
  }

  const rawProtocol = readString("sync_protocol", "auto");
  const syncProtocol = SYNC_PROTOCOLS.has(rawProtocol)
    ? (rawProtocol as "auto" | "hub" | "legacy")
    : "unknown";
  if (syncProtocol === "unknown") {
    warnings.push(`sync_protocol "${rawProtocol}" is not auto|hub|legacy`);
  }

  const protocol: AtuinEffectiveProtocol =
    syncProtocol === "hub"
      ? "hub"
      : syncProtocol === "legacy"
        ? "legacy"
        : syncProtocol === "auto"
          ? officialServer
            ? "hub"
            : "legacy"
          : "unknown";

  const rawSyncMode = readString("sync.mode", "full");
  if (!SYNC_MODES.has(rawSyncMode)) {
    warnings.push(`sync.mode "${rawSyncMode}" is not full|upload|download|off`);
  }

  // -- search / filter settings -------------------------------------------
  // Raw values only: `filter_mode` and `search.filters` entries are validated
  // against the pinned FilterMode set by the history layer
  // (`shared/history/filter-mode.ts`), keeping `state/` free of history types.
  const rawFilterMode = getSetting(merged, "filter_mode");
  let filterMode: string | undefined;
  if (rawFilterMode !== undefined) {
    const value = asString(rawFilterMode);
    if (value === undefined) {
      warnings.push("filter_mode has an unexpected type; ignored");
    } else {
      filterMode = value;
    }
  }

  const rawSearchFilters = getSetting(merged, "search.filters");
  // `Search::default().filters` upstream, in declaration order.
  const DEFAULT_SEARCH_FILTERS = [
    "global",
    "host",
    "session",
    "session-preload",
    "workspace",
    "directory",
  ];
  let searchFilters = DEFAULT_SEARCH_FILTERS;
  if (rawSearchFilters !== undefined) {
    const list = asStringList(rawSearchFilters);
    if (list === undefined) {
      warnings.push("search.filters has an unexpected type; using defaults");
    } else {
      searchFilters = list;
    }
  }

  const search = {
    ...(filterMode !== undefined ? { filterMode } : {}),
    filters: searchFilters,
    workspaces: readBool("workspaces", true),
    recencyScoreMultiplier: readFloat("search.recency_score_multiplier", 1.0),
    frequencyScoreMultiplier: readFloat(
      "search.frequency_score_multiplier",
      1.0,
    ),
    frecencyScoreMultiplier: readFloat("search.frecency_score_multiplier", 1.0),
  };

  const daemonSyncFrequencyRaw = getSetting(merged, "daemon.sync_frequency");
  let daemonSyncFrequency: string | undefined;
  if (daemonSyncFrequencyRaw !== undefined) {
    const value = asString(daemonSyncFrequencyRaw);
    if (value === undefined) {
      warnings.push("daemon.sync_frequency has an unexpected type; ignored");
    } else {
      daemonSyncFrequency = value;
    }
  }

  const extraHeadersRaw = getSetting(merged, "extra_headers");
  let extraHeaderCount = 0;
  const extraHeaders: Record<string, string> = {};
  if (extraHeadersRaw !== undefined) {
    if (isRecord(extraHeadersRaw)) {
      extraHeaderCount = Object.keys(extraHeadersRaw).length;
      // Upstream types `extra_headers` as `HashMap<String, SecretString>`;
      // non-string values cannot be headers, so drop them with a warning
      // rather than failing the whole inspection.
      for (const [name, value] of Object.entries(extraHeadersRaw)) {
        if (typeof value === "string") {
          extraHeaders[name] = value;
        } else {
          warnings.push(
            `extra_headers entry "${name}" is not a string; ignored`,
          );
        }
      }
    } else {
      warnings.push("extra_headers has an unexpected type; ignored");
    }
  }

  return {
    configFileExists: exists,
    ...(parseError !== undefined ? { parseError } : {}),
    dataDir,
    dataDirSource,
    dbPath: dbLocation.location,
    recordStorePath: recordLocation.location,
    keyPath: keySetting.path ?? join(dataDir, "key"),
    metaDbPath: metaSetting.path ?? join(dataDir, "meta.db"),
    ...(socketSetting.path !== undefined
      ? { daemonSocketPath: socketSetting.path }
      : {}),
    daemonPidfilePath: pidfileSetting.path ?? join(dataDir, "atuin-daemon.pid"),
    syncAddress,
    syncAddressValid,
    syncProtocol,
    protocol,
    officialServer,
    autoSync: readBool("auto_sync", true),
    syncFrequency: readString("sync_frequency", "5m"),
    syncMode: rawSyncMode,
    storeFailed: readBool("store_failed", true),
    secretsFilter: readBool("secrets_filter", true),
    stripTrailingWhitespace: readBool("strip_trailing_whitespace", true),
    historyFilterCount: readCount("history_filter"),
    cwdFilterCount: readCount("cwd_filter"),
    historyFilters: readStringList("history_filter"),
    cwdFilters: readStringList("cwd_filter"),
    daemonEnabled: readBool("daemon.enabled", false),
    daemonAutostart: readBool("daemon.autostart", false),
    daemonSystemdSocket: readBool("daemon.systemd_socket", false),
    daemonTcpPort: readInt("daemon.tcp_port", 8889),
    ...(daemonSyncFrequency !== undefined ? { daemonSyncFrequency } : {}),
    extraHeaderCount,
    extraHeaders,
    search,
    envOverrides,
    warnings,
  };
}
