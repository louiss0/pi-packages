/**
 * Pi-free types for Atuin state inspection.
 *
 * Everything here describes what the extension can observe about the local
 * Atuin installation: resolved paths, parsed config, per-store schema state,
 * auth/key/daemon status. No Pi types, no secret values — tokens are reduced
 * to booleans inside the inspector and never reach this surface.
 */

import type { AtuinBackend } from "../settings";

/** Extension name used for settings registration and reads. */
export const EXTENSION_NAME = "pi-completion-atuin";

/** The pinned upstream compatibility boundary this package targets. */
export const PINNED_ATUIN_VERSION = "18.30.x";

/** The local stores that make up Atuin's on-disk state. */
export type AtuinStoreKind = "history" | "records" | "meta";

/**
 * Inspection outcome for one local store.
 *
 * - `missing`: the file does not exist — fresh state, distinguishable from an
 *   existing but incompatible database.
 * - `compatible`: the applied sqlx migration set matches the pinned 18.30.x
 *   schema exactly (versions, checksums, success flags) and the expected
 *   tables are present. This is the only state that is write-compatible.
 * - `incompatible`: an existing database whose schema is not the pinned one —
 *   outdated, ahead of the pin, checksum-divergent, or missing expected
 *   tables. Write-incompatible; fail closed.
 * - `unknown`: the schema cannot be determined — non-file location
 *   (`:memory:`/URI), unreadable or non-SQLite file, or no `_sqlx_migrations`
 *   table. Treated as write-incompatible.
 */
export type AtuinStoreState =
  | "missing"
  | "compatible"
  | "incompatible"
  | "unknown";

/** Why an existing database failed pinned-schema verification. */
export type AtuinSchemaMismatch =
  | "outdated"
  | "ahead"
  | "checksum-mismatch"
  | "failed-migration"
  | "missing-migrations-table"
  | "missing-table";

/** Inspection result for a single Atuin store. */
export interface AtuinStoreInspection {
  kind: AtuinStoreKind;
  /** Resolved filesystem path, or the URI/`:memory:` description. */
  location: string;
  /** How the store location was configured. */
  locationKind: "file" | "uri" | "memory";
  state: AtuinStoreState;
  /**
   * Whether the direct backend may write to this store. True only for
   * `compatible`; `missing` is fresh state that still needs initialization,
   * and `incompatible`/`unknown` fail closed.
   */
  writeCompatible: boolean;
  /** Newest pinned migration version, when `state` is `compatible`. */
  schemaVersion?: number;
  /** Count of applied migrations seen in `_sqlx_migrations`. */
  appliedMigrations?: number;
  /** Machine-readable mismatch reason for `incompatible`/`unknown`. */
  mismatch?: AtuinSchemaMismatch;
  /** Human-readable detail (never contains secrets). */
  detail?: string;
}

/** Where a `DbLocation`-style setting points. */
export type AtuinDbLocation =
  | { kind: "file"; path: string }
  | { kind: "uri"; value: string }
  | { kind: "memory" };

/** Effective sync protocol after `auto` inference, mirroring `is_hub_sync`. */
export type AtuinEffectiveProtocol = "hub" | "legacy" | "unknown";

/** Authentication state derived from `meta.db`, mirroring `resolve_sync_auth`. */
export type AtuinAuthState = "hub" | "hub-cli" | "legacy" | "none" | "unknown";

export interface AtuinAuthInspection {
  state: AtuinAuthState;
  /** Whether any session material exists (mirrors `MetaStore::logged_in`). */
  loggedIn: boolean;
  /** `sync_turned_off` meta key state; `enabled` is the upstream default. */
  syncChoice: "enabled" | "disabled" | "unknown";
  /** Machine host id (UUID, not a secret) when meta.db is readable. */
  hostId?: string;
  /** `last_sync_time` meta value as stored (RFC 3339). */
  lastSync?: string;
  detail?: string;
}

export type AtuinKeyState = "present" | "missing" | "unreadable";

export interface AtuinKeyInspection {
  path: string;
  state: AtuinKeyState;
  /** `ATUIN_ENCRYPTION_KEY` is set (value never read into the snapshot). */
  envOverride: boolean;
}

export type AtuinDaemonState = "running" | "not-running" | "unknown";

export interface AtuinDaemonInspection {
  /** `[daemon] enabled` from effective config. */
  enabled: boolean;
  autostart: boolean;
  systemdSocket: boolean;
  /** Configured `daemon.socket_path`, when set. */
  configuredSocketPath?: string;
  /** Best-known socket path (pidfile-recorded or first existing candidate). */
  socketPath?: string;
  socketExists: boolean;
  pidfilePath: string;
  tcpPort: number;
  /**
   * `running` is a pidfile+pid-liveness heuristic, not daemon IPC
   * verification; exact daemon verification is a later ticket.
   */
  state: AtuinDaemonState;
  pid?: number;
  /** Daemon version recorded in the pidfile `v1` payload, when present. */
  version?: string;
  detail?: string;
}

/** Presence flags for secret-bearing environment variables. Values are never captured. */
export interface AtuinSecretEnvFlags {
  /** `ATUIN_SESSION` is set — upstream session override for recorded commands. */
  session: boolean;
  /** `ATUIN_API_TOKEN` is set — Hub API token fallback for `atuin login`. */
  apiToken: boolean;
  /** `ATUIN_ENCRYPTION_KEY` is set — encryption key fallback for login flows. */
  encryptionKey: boolean;
}

/** Path/environment resolution summary (pre-config-file layer). */
export interface AtuinPathInspection {
  homeDir?: string;
  /** Effective `ATUIN_HOME` (env override or `~/.atuin` default). */
  atuinHome: string;
  atuinHomeFromEnv: boolean;
  /** Resolved `config.toml` path per upstream `config_path` precedence. */
  configFile: string;
  /** Directory that relative config path settings resolve against. */
  configDir: string;
  /**
   * Upstream `unconfigured_data_dir`: the data dir in use when `data_dir` is
   * not set in config — `$ATUIN_HOME/data`, or a surviving legacy data dir.
   */
  unconfiguredDataDir: string;
  /** Legacy config file hidden by an existing `~/.atuin/config.toml`, if any. */
  shadowedLegacyConfig?: string;
  /** Legacy data dir hidden by the unconfigured data dir, if any. */
  shadowedLegacyDataDir?: string;
}

/**
 * Effective `[search]` and filter settings, kept as raw config values.
 * Enum validation (`filter_mode`, `search.filters` entries) happens in the
 * history layer (`shared/history/filter-mode.ts`) so `state/` stays free of
 * history-domain types.
 */
export interface AtuinSearchInspection {
  /**
   * Raw `filter_mode` string when configured as a string. Unrecognized
   * values are reported by consumers, not here — upstream would fail the
   * whole config parse, while this inspector degrades tolerantly.
   */
  filterMode?: string;
  /**
   * Raw `search.filters` entries. When the key is unset the upstream
   * `Search::default()` list is reported: `global`, `host`, `session`,
   * `session-preload`, `workspace`, `directory` — in that order.
   */
  filters: string[];
  /** `workspaces` toggle (upstream default true). */
  workspaces: boolean;
  /** `search.recency_score_multiplier` (upstream default 1.0). */
  recencyScoreMultiplier: number;
  /** `search.frequency_score_multiplier` (upstream default 1.0). */
  frequencyScoreMultiplier: number;
  /** `search.frecency_score_multiplier` (upstream default 1.0). */
  frecencyScoreMultiplier: number;
}

/** Effective (defaults + config file + `ATUIN_*` env) settings for status. */
export interface AtuinConfigInspection {
  configFileExists: boolean;
  /** TOML parse failure detail; config is treated as absent when set. */
  parseError?: string;
  /** Effective `data_dir` after config/env resolution. */
  dataDir: string;
  dataDirSource: "environment" | "config" | "default";
  /** Resolved `db_path` (history store) as a `DbLocation`. */
  dbPath: AtuinDbLocation;
  /** Resolved `record_store_path` (records store) as a `DbLocation`. */
  recordStorePath: AtuinDbLocation;
  /** Resolved `key_path`. */
  keyPath: string;
  /** Resolved `meta.db_path`. */
  metaDbPath: string;
  /** Configured `daemon.socket_path`, when set in config/env. */
  daemonSocketPath?: string;
  /** Resolved `daemon.pidfile_path`. */
  daemonPidfilePath: string;
  syncAddress: string;
  syncAddressValid: boolean;
  /** Raw `sync_protocol` setting: `auto` | `hub` | `legacy` | `unknown`. */
  syncProtocol: "auto" | "hub" | "legacy" | "unknown";
  /** Resolved protocol (`auto` inferred from the server origin). */
  protocol: AtuinEffectiveProtocol;
  /** Whether `sync_address` is an official Atuin origin. */
  officialServer: boolean;
  autoSync: boolean;
  /** Raw `sync_frequency` duration string, e.g. `5m`. */
  syncFrequency: string;
  /** Raw `[sync] mode` value (`full` | `upload` | `download` | `off` | other). */
  syncMode: string;
  /** `store_failed` setting (default true). */
  storeFailed: boolean;
  /** `secrets_filter` setting (default true). */
  secretsFilter: boolean;
  /** `strip_trailing_whitespace` setting (default true). */
  stripTrailingWhitespace: boolean;
  historyFilterCount: number;
  cwdFilterCount: number;
  /**
   * Raw `history_filter`/`cwd_filter` regex sources. Status rendering shows
   * only the counts; the recording path compiles these into the storage
   * filter. Values may contain sensitive patterns — never log them.
   */
  historyFilters: string[];
  cwdFilters: string[];
  /** `[daemon]` settings relevant to status. */
  daemonEnabled: boolean;
  daemonAutostart: boolean;
  daemonSystemdSocket: boolean;
  daemonTcpPort: number;
  /** Raw `daemon.sync_frequency` duration string, when set. */
  daemonSyncFrequency?: string;
  /** Number of `extra_headers` entries (values are secrets — never shown). */
  extraHeaderCount: number;
  /**
   * Raw `extra_headers` name → value pairs, consumed only by the sync
   * client's request builder (upstream `extra_headers_map`). SECRET: values
   * may carry credentials — never render, log, notify, or persist them.
   * Only string-valued entries are collected; non-string values are dropped
   * with a config warning.
   */
  extraHeaders: Record<string, string>;
  /** Effective search/filter settings for completion and picker ranking. */
  search: AtuinSearchInspection;
  /** `ATUIN_*` env override names that were applied, for transparency. */
  envOverrides: string[];
  /** Non-fatal config observations (invalid values, ignored env vars, …). */
  warnings: string[];
}

/** Backend selection surfaced in status. */
export interface AtuinBackendInspection {
  configured: AtuinBackend;
  /**
   * What the backend setting resolves to. `auto` prefers the pinned direct
   * backend; `cli` reports the explicit selection (CLI execution arrives with
   * later tickets).
   */
  resolved: "direct" | "cli";
}

/** The complete, secret-free snapshot rendered by `/atuin`. */
export interface AtuinStateSnapshot {
  pinnedVersion: typeof PINNED_ATUIN_VERSION;
  inspectedAt: string;
  paths: AtuinPathInspection;
  environment: {
    atuinHome: boolean;
    atuinConfigDir: boolean;
    xdgConfigHome: boolean;
    xdgDataHome: boolean;
    secrets: AtuinSecretEnvFlags;
  };
  config: AtuinConfigInspection;
  auth: AtuinAuthInspection;
  key: AtuinKeyInspection;
  backend: AtuinBackendInspection;
  daemon: AtuinDaemonInspection;
  stores: Record<AtuinStoreKind, AtuinStoreInspection>;
  /** Non-fatal observations (shadowed dirs, ignored env values, …). */
  warnings: string[];
}
