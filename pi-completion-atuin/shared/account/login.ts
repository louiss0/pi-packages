/**
 * Login/registration orchestration for `/atuin:login` and `/atuin:register`,
 * mirroring upstream `crates/atuin/src/command/client/account/login.rs` at
 * the pinned 18.30.x boundary.
 *
 * Shared phases (used by the protocol dispatcher, the Hub flow, and the
 * legacy-only register flow):
 * 1. Fail closed when a daemon may be running — verified daemon IPC when
 *    `deps.probeDaemon` is wired, else the pidfile heuristic — because
 *    key/session mutations never run beside a live daemon (issue #68).
 * 2. Server selection: optional address argument or prompt, explicit
 *    legacy/Hub choice for self-hosted servers, targeted `config.toml`
 *    rewrite of `sync_address`/`sync_protocol` only.
 * 3. Key resolution: `ATUIN_ENCRYPTION_KEY` when set, else an interactive
 *    prompt whose blank answer means "use the existing key file" or
 *    "generate a new one". A generated key is only a candidate until the
 *    remote verifies it.
 * 4. Session save with a `meta.db` snapshot for rollback, remote key
 *    verification against the record index, `WrongKey` retries with a
 *    freshly prompted key (never for scripted keys), and key persistence
 *    only after verification — refusing to overwrite an undecodable key
 *    file or strand residual records it cannot decrypt.
 *
 * `prepareLegacyAccountTarget` + `runSessionKeyFlow` are the legacy-only
 * halves shared verbatim with `/atuin:register`; `resolveLoginTarget` /
 * `applyLoginTarget` / `finalizeLoginSession` are the protocol-aware phases
 * the `/atuin:login` dispatcher and the Hub flow build on.
 *
 * Cancellation or failure after the session save restores the prior meta
 * keys exactly — no half-authenticated state is left behind.
 */

import { AtuinKey } from "../crypto/key";
import { overwriteKeyFile, storeKeyFile } from "../crypto/keyfile";
import type { RandomBytesFn } from "../crypto/random";
import { secureRandomBytes } from "../crypto/random";
import type { DaemonProbe } from "../daemon/routing";
import { ensureInitialBackup, type BackupDeps } from "../state/backup";
import {
  planSyncConfigUpdate,
  type SyncConfigUpdates,
} from "../state/config-edit";
import {
  openMetaStore,
  restoreAuthState,
  saveSessionToken,
  snapshotAuthState,
  type MetaDb,
  type SqliteDatabase,
} from "../state/meta";
import type { SqliteReader } from "../state/store";
import type { AtuinStateSnapshot } from "../state/types";
import { assertDaemonClearForAccountMutation } from "./daemon-guard";
import { AtuinAccountError, accountError } from "./errors";
import {
  createLegacySyncClient,
  type HttpFetch,
  type LegacySyncClient,
} from "./http";
import {
  checkResidualRecords,
  type ResidualRecordsResult,
} from "./local-records";
import {
  verifyKeyAgainstRemote,
  type RemoteKeyVerdict,
  type RemoteRecordClient,
} from "./remote-verify";

// ---------------------------------------------------------------------------
// Prompts (Pi-free; the entrypoint adapts ctx.ui.*)
// ---------------------------------------------------------------------------

export interface LoginPrompts {
  notify(message: string, level: "info" | "warning" | "error"): void;
  /** Plaintext single-line entry; `undefined` means cancelled. */
  text(input: {
    title: string;
    placeholder?: string;
  }): Promise<string | undefined>;
  /** Masked entry; `undefined` means cancelled. */
  secret(input: {
    title: string;
    helpText?: string;
    allowEmpty: boolean;
  }): Promise<string | undefined>;
  /** Single-choice selector; `undefined` means cancelled. */
  select(input: {
    title: string;
    options: { value: string; label: string; description?: string }[];
  }): Promise<string | undefined>;
}

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface AtuinLoginDeps {
  env: Record<string, string | undefined>;
  exists(path: string): boolean;
  readText(path: string): string | undefined;
  /** Atomic text write (temp + rename in production). */
  writeTextFile(path: string, content: string): void;
  /** Recursive directory creation. */
  makeDir(path: string): void;
  /** Read-write SQLite open (creates the file); used for meta.db. */
  openDatabase(path: string): SqliteDatabase;
  /** Read-only SQLite open; used for records.db inspection. */
  openSqlite(path: string): SqliteReader;
  fetch: HttpFetch;
  prompts: LoginPrompts;
  /** Re-inspect Atuin state; called again after config.toml changes. */
  inspectState(): AtuinStateSnapshot;
  backup: BackupDeps;
  randomBytes?: RandomBytesFn;
  networkTimeoutMs?: number;
  /**
   * Opens `url` in a visible browser for Hub sign-in; returns `false` when
   * no browser the user can see is available (SSH, headless) so the caller
   * must display the URL itself. Production wiring lives in `node-deps.ts`.
   */
  openBrowser?(url: string): boolean;
  /** Hostname reported to the Hub in CLI-code sign-in requests. */
  hostname?(): string;
  /** Clock for the Hub sign-in poll deadline; tests inject a fake. */
  now?(): number;
  /** Sleep between Hub sign-in polls; tests inject an instant one. */
  sleep?(ms: number): Promise<void>;
  /** Aborts the Hub browser sign-in poll; aborting stores no auth state. */
  cancelSignal?: AbortSignal;
  /**
   * Daemon IPC probe for the coexistence guard (issue #68). When provided,
   * verified IPC — not just the pidfile heuristic — decides whether a
   * daemon is running before key/session state is mutated; when absent the
   * guard falls back to `snapshot.daemon` alone.
   */
  probeDaemon?: DaemonProbe;
}

export interface LoginOptions {
  /** Optional server address (`/atuin:login <url>`). */
  addressArg?: string;
  /**
   * Explicit `hub`/`legacy` protocol request (the `/atuin:login hub|legacy`
   * keyword). An `ATUIN_SYNC_PROTOCOL` pin still wins, and an explicit
   * `sync_protocol` value on an official origin is honored unless `hub` is
   * requested — self-hosted servers always get an explicit choice.
   */
  protocolHint?: "legacy" | "hub";
}

export type LegacyLoginOptions = LoginOptions;

export type LoginKeyKind = "existing" | "generated" | "provided" | "env";

export interface LegacyLoginResult {
  /** Effective sync address the session was created against. */
  address: string;
  /** Display host for notifications. */
  server: string;
  protocol: "legacy";
  /** How the encryption key was obtained. */
  key: LoginKeyKind;
  /** `remote` = verified against the record index; `unreachable` = finalized
   *  anyway after a transient verification failure (upstream behavior). */
  keyVerified: "remote" | "unreachable";
  configChanged: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const OFFICIAL_ORIGINS = new Set([
  new URL("https://api.atuin.sh").origin,
  new URL("https://hub.atuin.sh").origin,
]);

export function cancelled(): AtuinAccountError {
  return accountError("account.cancelled", "login cancelled");
}

export function normalizeSyncAddress(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

export function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
}

function isOfficialAddress(address: string): boolean {
  try {
    return OFFICIAL_ORIGINS.has(new URL(address).origin);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Shared preparation phases (daemon guard + config commit)
// ---------------------------------------------------------------------------

/**
 * Fail closed when a daemon may be running (issue #68 — verified IPC when
 * `deps.probeDaemon` is wired, else the pidfile heuristic); warn when it is
 * enabled but verified stopped (it picks up the new session on its next
 * start). Shared by every account flow's target preparation.
 */
async function assertAccountDaemonStopped(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
): Promise<void> {
  await assertDaemonClearForAccountMutation(deps.probeDaemon, snapshot.daemon);
  if (snapshot.daemon.enabled) {
    deps.prompts.notify(
      "Atuin daemon is enabled but not running; it will pick up the new session on its next start",
      "info",
    );
  }
}

/**
 * Commit a targeted `config.toml` update: backup, atomic write, surface
 * edit notes, and re-inspect. Returns the (possibly unchanged) snapshot and
 * whether the file was rewritten.
 */
function commitServerTargetConfig(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  configUpdates: SyncConfigUpdates,
): { snapshot: AtuinStateSnapshot; configChanged: boolean } {
  const { prompts } = deps;
  const configFile = snapshot.paths.configFile;
  const existingConfig = deps.readText(configFile) ?? "";
  const editPlan = planSyncConfigUpdate(existingConfig, configUpdates);
  if (!editPlan.changed) {
    return { snapshot, configChanged: false };
  }

  runBackup(deps, snapshot);
  try {
    deps.writeTextFile(configFile, editPlan.content);
  } catch (error) {
    throw accountError(
      "account.config",
      `could not write ${configFile}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }
  for (const note of editPlan.notes) {
    prompts.notify(`config.toml: ${note}`, "warning");
  }
  return { snapshot: deps.inspectState(), configChanged: true };
}

// ---------------------------------------------------------------------------
// Server selection
// ---------------------------------------------------------------------------

export interface ServerTarget {
  /** The address the user asked for (normalized); may differ from the
   *  effective address when env pins override config. */
  requested: string;
  configUpdates: SyncConfigUpdates;
  /** The resolved protocol choice — always explicit, never guessed for
   *  self-hosted servers. */
  protocol: "legacy" | "hub";
}

async function resolveServerTarget(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  options: LoginOptions,
): Promise<ServerTarget> {
  const cfg = snapshot.config;
  const envAddressPinned = cfg.envOverrides.includes("ATUIN_SYNC_ADDRESS");
  const envProtocolPinned = cfg.envOverrides.includes("ATUIN_SYNC_PROTOCOL");
  const { prompts } = deps;
  const addressArg = options.addressArg;
  const hint = options.protocolHint;

  // -- Address -------------------------------------------------------------
  let address: string;
  if (envAddressPinned) {
    if (addressArg !== undefined && addressArg.trim() !== "") {
      prompts.notify(
        "ATUIN_SYNC_ADDRESS is set; the address argument is ignored",
        "warning",
      );
    }
    prompts.notify(
      "ATUIN_SYNC_ADDRESS is set; the environment pins the sync server",
      "warning",
    );
    address = cfg.syncAddress;
  } else if (addressArg !== undefined && addressArg.trim() !== "") {
    const normalized = normalizeSyncAddress(addressArg);
    if (normalized === undefined) {
      throw accountError(
        "account.invalid-address",
        `"${addressArg}" is not a valid http(s) URL`,
      );
    }
    address = normalized;
  } else {
    const options: { value: string; label: string }[] = [];
    if (cfg.syncAddressValid) {
      options.push({
        value: "current",
        label: `Current server (${hostOf(cfg.syncAddress)})`,
      });
    }
    options.push({
      value: "official",
      label: "Atuin Cloud (official server)",
    });
    options.push({
      value: "custom",
      label: "Other / self-hosted server…",
    });

    const pick = await prompts.select({
      title: "Atuin sync server",
      options,
    });
    if (pick === undefined) throw cancelled();

    if (pick === "current") {
      const normalized = normalizeSyncAddress(cfg.syncAddress);
      if (normalized === undefined) {
        throw accountError(
          "account.invalid-address",
          `configured sync_address "${cfg.syncAddress}" is not a valid URL`,
        );
      }
      address = normalized;
    } else if (pick === "official") {
      address = "https://api.atuin.sh/";
    } else {
      for (;;) {
        const raw = await prompts.text({
          title: "Sync server address",
          placeholder: "https://sync.example.com",
        });
        if (raw === undefined) throw cancelled();
        const normalized = normalizeSyncAddress(raw);
        if (normalized !== undefined) {
          address = normalized;
          break;
        }
        prompts.notify(`"${raw}" is not a valid http(s) URL`, "warning");
      }
    }
  }

  // -- Protocol ------------------------------------------------------------
  // The choice is always explicit: an `ATUIN_SYNC_PROTOCOL` pin, an explicit
  // `sync_protocol` config value on an official origin, a `hub`/`legacy`
  // argument hint, the wizard prompt for self-hosted servers, or Hub
  // inference for official origins — never a silent guess.
  let protocol: "legacy" | "hub";
  if (envProtocolPinned) {
    // The environment decides; cfg.protocol already reflects the merge.
    if (hint !== undefined) {
      prompts.notify(
        `ATUIN_SYNC_PROTOCOL pins the sync protocol; ignoring the "${hint}" protocol request`,
        "warning",
      );
    }
    if (cfg.protocol === "hub") {
      protocol = "hub";
    } else if (cfg.protocol === "legacy") {
      protocol = "legacy";
    } else {
      throw accountError(
        "account.config",
        `effective sync protocol is "${cfg.protocol}"; expected legacy or hub`,
      );
    }
  } else if (isOfficialAddress(address)) {
    // Official origins default to Hub (upstream `is_hub_sync` inference);
    // an explicit `sync_protocol = "legacy"` config value keeps the legacy
    // flow, and a `legacy` hint does the same for this login. A `hub` hint
    // overrides a stale explicit-legacy config because the user just asked
    // for Hub — the config write below records the new choice.
    if (cfg.syncProtocol === "legacy" && hint !== "hub") {
      protocol = "legacy";
    } else {
      protocol = hint === "legacy" ? "legacy" : "hub";
    }
  } else if (hint !== undefined) {
    // Self-hosted + explicit keyword: the user's choice, no prompt needed.
    protocol = hint;
  } else if (cfg.syncProtocol === "hub" || cfg.syncProtocol === "legacy") {
    // An explicit `sync_protocol` in config.toml is itself the explicit
    // choice — it was set deliberately (possibly for this very server), so
    // no wizard prompt is needed. `auto` still falls through to the prompt.
    protocol = cfg.syncProtocol;
  } else {
    const pick = await prompts.select({
      title: `Sync protocol for ${hostOf(address)}`,
      options: [
        {
          value: "legacy",
          label: "Legacy (username + password)",
        },
        {
          value: "hub",
          label: "Hub (browser sign-in or API token)",
        },
      ],
    });
    if (pick === undefined) throw cancelled();
    protocol = pick === "hub" ? "hub" : "legacy";
  }

  // -- Config updates ------------------------------------------------------
  const configUpdates: SyncConfigUpdates = {};
  if (!envAddressPinned) {
    const current = cfg.syncAddressValid
      ? normalizeSyncAddress(cfg.syncAddress)
      : undefined;
    if (current !== address) {
      configUpdates.syncAddress = address;
    }
  }
  if (!envProtocolPinned) {
    // Write `sync_protocol` only when the protocol that would take effect
    // under the *current* setting (applied to the new address) differs from
    // the resolved choice. `auto` already infers official→hub and
    // self-hosted→legacy, so matching cases keep `auto` and its flexibility;
    // an `unknown` value always gets repaired by the resolved choice.
    const effectiveUnderCurrent =
      cfg.syncProtocol === "auto"
        ? isOfficialAddress(address)
          ? ("hub" as const)
          : ("legacy" as const)
        : cfg.syncProtocol === "unknown"
          ? undefined
          : cfg.syncProtocol;
    if (effectiveUnderCurrent !== protocol) {
      configUpdates.syncProtocol = protocol;
    }
  }

  return { requested: address, configUpdates, protocol };
}

/**
 * Legacy-only server resolution for `/atuin:register` (and the legacy-only
 * `runLegacyLogin` wrapper): identical address selection to
 * `resolveServerTarget`, but the protocol is never a choice — Hub targets
 * are rejected with `account.hub-unsupported` and a self-hosted pick always
 * records an explicit `sync_protocol = "legacy"`.
 */
async function resolveLegacyServerTarget(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  addressArg: string | undefined,
): Promise<{ requested: string; configUpdates: SyncConfigUpdates }> {
  const cfg = snapshot.config;
  const envAddressPinned = cfg.envOverrides.includes("ATUIN_SYNC_ADDRESS");
  const envProtocolPinned = cfg.envOverrides.includes("ATUIN_SYNC_PROTOCOL");
  const { prompts } = deps;

  // -- Address -------------------------------------------------------------
  let address: string;
  if (envAddressPinned) {
    if (addressArg !== undefined && addressArg.trim() !== "") {
      prompts.notify(
        "ATUIN_SYNC_ADDRESS is set; the address argument is ignored",
        "warning",
      );
    }
    prompts.notify(
      "ATUIN_SYNC_ADDRESS is set; the environment pins the sync server",
      "warning",
    );
    address = cfg.syncAddress;
  } else if (addressArg !== undefined && addressArg.trim() !== "") {
    const normalized = normalizeSyncAddress(addressArg);
    if (normalized === undefined) {
      throw accountError(
        "account.invalid-address",
        `"${addressArg}" is not a valid http(s) URL`,
      );
    }
    address = normalized;
  } else {
    const options: { value: string; label: string }[] = [];
    if (cfg.syncAddressValid) {
      options.push({
        value: "current",
        label: `Current server (${hostOf(cfg.syncAddress)})`,
      });
    }
    options.push({
      value: "official",
      label: "Atuin Cloud (official server)",
    });
    options.push({
      value: "custom",
      label: "Other / self-hosted server…",
    });

    const pick = await prompts.select({
      title: "Atuin sync server",
      options,
    });
    if (pick === undefined) throw cancelled();

    if (pick === "current") {
      const normalized = normalizeSyncAddress(cfg.syncAddress);
      if (normalized === undefined) {
        throw accountError(
          "account.invalid-address",
          `configured sync_address "${cfg.syncAddress}" is not a valid URL`,
        );
      }
      address = normalized;
    } else if (pick === "official") {
      address = "https://api.atuin.sh/";
    } else {
      for (;;) {
        const raw = await prompts.text({
          title: "Sync server address",
          placeholder: "https://sync.example.com",
        });
        if (raw === undefined) throw cancelled();
        const normalized = normalizeSyncAddress(raw);
        if (normalized !== undefined) {
          address = normalized;
          break;
        }
        prompts.notify(`"${raw}" is not a valid http(s) URL`, "warning");
      }
    }
  }

  // -- Protocol ------------------------------------------------------------
  // Explicit `sync_protocol = "legacy"` is honored even for official origins
  // (upstream `is_hub_sync` only infers Hub for `auto`).
  if (envProtocolPinned) {
    // The environment decides; cfg.protocol already reflects the merge.
    if (cfg.protocol === "hub") {
      throw accountError(
        "account.hub-unsupported",
        "ATUIN_SYNC_PROTOCOL selects the Hub protocol; Hub login arrives with a later ticket",
      );
    }
    if (cfg.protocol !== "legacy") {
      throw accountError(
        "account.config",
        `effective sync protocol is "${cfg.protocol}"; expected legacy`,
      );
    }
  } else if (isOfficialAddress(address) && cfg.syncProtocol !== "legacy") {
    throw accountError(
      "account.hub-unsupported",
      "the official Atuin server uses the Hub protocol; Hub login arrives with a later ticket",
    );
  } else if (!isOfficialAddress(address)) {
    const pick = await prompts.select({
      title: `Sync protocol for ${hostOf(address)}`,
      options: [
        {
          value: "legacy",
          label: "Legacy (username + password)",
        },
        {
          value: "hub",
          label: "Hub (browser sign-in — not yet available)",
        },
      ],
    });
    if (pick === undefined) throw cancelled();
    if (pick !== "legacy") {
      throw accountError(
        "account.hub-unsupported",
        "Hub login arrives with a later ticket; choose Legacy or a different server",
      );
    }
  }
  // Official address + explicit "legacy" sync_protocol falls through: the
  // user already recorded a deliberate legacy choice upstream-style.

  // -- Config updates ------------------------------------------------------
  const configUpdates: SyncConfigUpdates = {};
  if (!envAddressPinned) {
    const current = cfg.syncAddressValid
      ? normalizeSyncAddress(cfg.syncAddress)
      : undefined;
    if (current !== address) {
      configUpdates.syncAddress = address;
    }
  }
  if (!envProtocolPinned && cfg.syncProtocol !== "legacy") {
    configUpdates.syncProtocol = "legacy";
  }

  return { requested: address, configUpdates };
}

// ---------------------------------------------------------------------------
// Key resolution + persistence plan
// ---------------------------------------------------------------------------

export interface ResolvedLoginKey {
  key: AtuinKey;
  kind: LoginKeyKind;
  /** True when the key came from `ATUIN_ENCRYPTION_KEY` (no wrong-key retry). */
  scripted: boolean;
}

function envKeyValue(deps: AtuinLoginDeps): string | undefined {
  const value = deps.env["ATUIN_ENCRYPTION_KEY"];
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

async function promptForKey(
  deps: AtuinLoginDeps,
  keyPath: string,
): Promise<ResolvedLoginKey> {
  const { prompts } = deps;
  const keyFileExists = deps.exists(keyPath);

  for (;;) {
    const raw = await prompts.secret({
      title: "Atuin encryption key",
      helpText: keyFileExists
        ? "Enter your key or mnemonic — or press Enter to use the existing key file"
        : "Enter your key or mnemonic — or press Enter to generate a new key",
      allowEmpty: true,
    });
    if (raw === undefined) throw cancelled();
    const trimmed = raw.trim();

    if (trimmed === "") {
      if (keyFileExists) {
        const text = deps.readText(keyPath);
        if (text === undefined) {
          throw accountError(
            "account.keyfile-invalid",
            `key file at ${keyPath} could not be read`,
          );
        }
        try {
          return {
            key: AtuinKey.decode(text),
            kind: "existing",
            scripted: false,
          };
        } catch (error) {
          throw accountError(
            "account.keyfile-invalid",
            `key file at ${keyPath} cannot be decoded — refusing to replace it`,
            error,
          );
        }
      }
      // No key file: generate a candidate. It is only persisted after the
      // remote verifies it can read the server's data (and the residual
      // check in planKeyPersist proves no local records are stranded).
      return {
        key: AtuinKey.generate(deps.randomBytes ?? secureRandomBytes),
        kind: "generated",
        scripted: false,
      };
    }

    try {
      return {
        key: AtuinKey.fromUserInput(trimmed),
        kind: "provided",
        scripted: false,
      };
    } catch {
      prompts.notify(
        "that is not a valid Atuin key or mnemonic — try again",
        "warning",
      );
    }
  }
}

export async function resolveLoginKey(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
): Promise<ResolvedLoginKey> {
  const scripted = envKeyValue(deps);
  if (scripted !== undefined) {
    try {
      return {
        key: AtuinKey.fromUserInput(scripted),
        kind: "env",
        scripted: true,
      };
    } catch (error) {
      throw accountError(
        "account.key-invalid",
        "ATUIN_ENCRYPTION_KEY is set but is not a valid key or mnemonic",
        error,
      );
    }
  }
  return promptForKey(deps, snapshot.config.keyPath);
}

// ---------------------------------------------------------------------------
// Key persistence plan
// ---------------------------------------------------------------------------

export type KeyPersistPlan =
  | { action: "none" }
  | { action: "write"; mode: "create" | "overwrite" }
  | {
      action: "error";
      code: "account.keyfile-invalid" | "account.residual-records";
      message: string;
    };

function residualBlockMessage(result: ResidualRecordsResult): string {
  const detail =
    result.kind === "undecryptable"
      ? `${result.failures} of ${result.encryptedRows} encrypted records cannot be decrypted with this key`
      : result.kind === "unknown"
        ? result.detail
        : "the records store could not be inspected";
  return (
    `refusing to store this key: ${detail}. ` +
    `Existing synced records would become unreadable. ` +
    `Restore the previous key, or resolve the records store first.`
  );
}

/**
 * Decide what persisting `key` at `keyPath` would do, without writing.
 * Fails closed on an undecodable existing key file and on residual records
 * the new key cannot decrypt — the "never silently replace / rekey" rule.
 * A key identical to the stored one needs no residual check.
 */
export function planKeyPersist(
  deps: Pick<AtuinLoginDeps, "exists" | "readText" | "openSqlite">,
  input: {
    keyPath: string;
    key: AtuinKey;
    recordStorePath: AtuinStateSnapshot["config"]["recordStorePath"];
  },
): KeyPersistPlan {
  const { keyPath, key, recordStorePath } = input;
  const keyFilePresent = deps.exists(keyPath);

  if (keyFilePresent) {
    const text = deps.readText(keyPath);
    if (text === undefined) {
      return {
        action: "error",
        code: "account.keyfile-invalid",
        message: `key file at ${keyPath} could not be read — refusing to overwrite it`,
      };
    }
    let decoded: AtuinKey;
    try {
      decoded = AtuinKey.decode(text);
    } catch {
      return {
        action: "error",
        code: "account.keyfile-invalid",
        message: `key file at ${keyPath} cannot be decoded — refusing to overwrite it`,
      };
    }
    if (decoded.equals(key)) {
      return { action: "none" };
    }
    // Different key: fall through to the residual-records check.
  }

  const residual = checkResidualRecords(recordStorePath, key, deps);
  if (residual.kind === "undecryptable" || residual.kind === "unknown") {
    return {
      action: "error",
      code: "account.residual-records",
      message: residualBlockMessage(residual),
    };
  }

  return {
    action: "write",
    mode: keyFilePresent ? "overwrite" : "create",
  };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

function backupFilesFor(
  snapshot: AtuinStateSnapshot,
): { role: string; path: string }[] {
  const files: { role: string; path: string }[] = [];
  const cfg = snapshot.config;
  files.push({ role: "config", path: snapshot.paths.configFile });
  files.push({ role: "key", path: cfg.keyPath });
  files.push({ role: "meta", path: cfg.metaDbPath });
  if (cfg.dbPath.kind === "file") {
    files.push({ role: "history", path: cfg.dbPath.path });
  }
  if (cfg.recordStorePath.kind === "file") {
    files.push({ role: "records", path: cfg.recordStorePath.path });
  }
  return files;
}

function runBackup(deps: AtuinLoginDeps, snapshot: AtuinStateSnapshot): void {
  ensureInitialBackup({
    dataDir: snapshot.config.dataDir,
    files: backupFilesFor(snapshot),
    deps: deps.backup,
  });
}

async function persistKey(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  key: AtuinKey,
): Promise<void> {
  const plan = planKeyPersist(deps, {
    keyPath: snapshot.config.keyPath,
    key,
    recordStorePath: snapshot.config.recordStorePath,
  });
  if (plan.action === "error") {
    throw accountError(plan.code, plan.message);
  }
  if (plan.action === "none") return;

  runBackup(deps, snapshot);
  if (plan.mode === "create") {
    storeKeyFile(snapshot.config.keyPath, key);
  } else {
    overwriteKeyFile(snapshot.config.keyPath, key);
  }
}

function openMeta(deps: AtuinLoginDeps, metaDbPath: string): MetaDb {
  try {
    return openMetaStore(metaDbPath, {
      exists: deps.exists,
      mkdir: deps.makeDir,
      openDatabase: deps.openDatabase,
    });
  } catch (error) {
    throw accountError(
      "account.meta",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

interface RetryOutcome {
  key: AtuinKey;
  kind: LoginKeyKind;
  verified: RemoteKeyVerdict;
}

/**
 * Wrong-key retry loop (upstream `KeyRetry::Prompt`). Returns the verified
 * (or finalize-anyway) replacement, or `undefined` when the user cancels —
 * the caller then rolls back the session and reports `account.wrong-key`.
 */
async function retryWrongKey(
  deps: AtuinLoginDeps,
  client: RemoteRecordClient,
  session: string,
): Promise<RetryOutcome | undefined> {
  const { prompts } = deps;

  for (;;) {
    const raw = await prompts.secret({
      title: "Encryption key mismatch",
      helpText:
        "The key did not match the server's data. Enter the correct key or mnemonic — leave empty or press Esc to cancel",
      allowEmpty: true,
    });
    if (raw === undefined || raw.trim() === "") {
      return undefined;
    }

    let candidate: AtuinKey;
    try {
      candidate = AtuinKey.fromUserInput(raw.trim());
    } catch {
      prompts.notify(
        "that is not a valid Atuin key or mnemonic — try again",
        "warning",
      );
      continue;
    }

    const verdict = await verifyKeyAgainstRemote(client, session, candidate);
    if (verdict === "valid") {
      return { key: candidate, kind: "provided", verified: "valid" };
    }
    if (verdict === "unreachable") {
      prompts.notify(
        "could not verify the replacement key against the server (network problem); " +
          "keeping the previously resolved key — sync may fail until connectivity returns",
        "warning",
      );
      return { key: candidate, kind: "provided", verified: "unreachable" };
    }
    // wrong-key → loop and prompt again.
  }
}

// ---------------------------------------------------------------------------
// Shared login preparation (inspect → daemon guard → server/protocol → config)
// ---------------------------------------------------------------------------

export interface LoginTargetResolution {
  /** State snapshot taken before any config write. */
  snapshot: AtuinStateSnapshot;
  target: ServerTarget;
}

export interface PreparedLogin {
  /** State snapshot after the config.toml commit (re-inspected). */
  snapshot: AtuinStateSnapshot;
  /** Effective sync address after env/config resolution. */
  effectiveAddress: string;
  /** The address the user asked for (normalized). */
  requestedAddress: string;
  configChanged: boolean;
  /** Effective sync protocol after the config commit. */
  protocol: AtuinStateSnapshot["config"]["protocol"];
}

/**
 * Phase 1 of every login flow: inspect state, fail closed on a live daemon,
 * and resolve the server + protocol through prompts. Performs no writes —
 * callers assert the resolved protocol before committing config.
 */
export async function resolveLoginTarget(
  deps: AtuinLoginDeps,
  options: LoginOptions = {},
): Promise<LoginTargetResolution> {
  const snapshot = deps.inspectState();
  await assertAccountDaemonStopped(deps, snapshot);
  const target = await resolveServerTarget(deps, snapshot, options);
  return { snapshot, target };
}

/**
 * Phase 2: commit the targeted `config.toml` update, re-inspect, and
 * validate the effective address/protocol. Protocol-specific flows assert
 * `prepared.protocol` themselves — this only rejects unusable targets.
 */
export async function applyLoginTarget(
  deps: AtuinLoginDeps,
  resolution: LoginTargetResolution,
): Promise<PreparedLogin> {
  const { prompts } = deps;
  const { target } = resolution;
  const committed = commitServerTargetConfig(
    deps,
    resolution.snapshot,
    target.configUpdates,
  );
  const snapshot = committed.snapshot;
  const configChanged = committed.configChanged;

  const effectiveAddress = normalizeSyncAddress(snapshot.config.syncAddress);
  if (effectiveAddress === undefined) {
    throw accountError(
      "account.config",
      `effective sync_address "${snapshot.config.syncAddress}" is not a valid URL`,
    );
  }
  const protocol = snapshot.config.protocol;
  if (protocol === "unknown") {
    throw accountError(
      "account.config",
      `effective sync protocol is "unknown"; expected legacy or hub`,
    );
  }
  if (
    !snapshot.config.envOverrides.includes("ATUIN_SYNC_ADDRESS") &&
    effectiveAddress !== target.requested
  ) {
    prompts.notify(
      `note: effective sync address is ${hostOf(effectiveAddress)} ` +
        `(requested ${hostOf(target.requested)})`,
      "info",
    );
  }

  return {
    snapshot,
    effectiveAddress,
    requestedAddress: target.requested,
    configChanged,
    protocol,
  };
}

export async function runWithLoginTarget<T>(
  deps: AtuinLoginDeps,
  resolution: LoginTargetResolution,
  flow: (prepared: PreparedLogin) => Promise<T>,
): Promise<T> {
  const configFile = resolution.snapshot.paths.configFile;
  const previousConfig = deps.readText(configFile) ?? "";
  const prepared = await applyLoginTarget(deps, resolution);

  try {
    return await flow(prepared);
  } catch (error) {
    if (
      prepared.configChanged &&
      error instanceof AtuinAccountError &&
      error.code === "account.already-logged-in"
    ) {
      try {
        deps.writeTextFile(configFile, previousConfig);
      } catch (rollbackError) {
        deps.prompts.notify(
          `could not restore ${configFile} after the account flow was rejected: ${
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError)
          }`,
          "warning",
        );
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Shared legacy account-target preparation (login + register)
// ---------------------------------------------------------------------------

export interface PreparedLegacyAccountTarget {
  /** Post-config-write snapshot (re-inspected when config.toml changed). */
  snapshot: AtuinStateSnapshot;
  /** Effective sync address after env/config resolution. */
  effectiveAddress: string;
  /** Display host for `effectiveAddress`. */
  server: string;
  configChanged: boolean;
}

/**
 * Shared front half of the legacy-only account flows (`/atuin:register` and
 * the legacy branch of `/atuin:login`): daemon guard, server selection
 * without a Hub option, targeted `config.toml` update, and effective
 * address/protocol validation. The auth-state guard stays with each caller —
 * login refuses an existing legacy session while registration refuses any
 * session.
 */
export async function prepareLegacyAccountTarget(
  deps: AtuinLoginDeps,
  addressArg: string | undefined,
): Promise<PreparedLegacyAccountTarget> {
  const { prompts } = deps;
  const inspected = deps.inspectState();
  await assertAccountDaemonStopped(deps, inspected);
  const target = await resolveLegacyServerTarget(deps, inspected, addressArg);
  const committed = commitServerTargetConfig(
    deps,
    inspected,
    target.configUpdates,
  );
  const snapshot = committed.snapshot;
  const configChanged = committed.configChanged;

  const effectiveAddress = normalizeSyncAddress(snapshot.config.syncAddress);
  if (effectiveAddress === undefined) {
    throw accountError(
      "account.config",
      `effective sync_address "${snapshot.config.syncAddress}" is not a valid URL`,
    );
  }
  if (snapshot.config.protocol === "hub") {
    throw accountError(
      "account.hub-unsupported",
      "the selected server resolves to the Hub protocol; Hub login arrives with a later ticket",
    );
  }
  if (snapshot.config.protocol !== "legacy") {
    throw accountError(
      "account.config",
      `effective sync protocol is "${snapshot.config.protocol}"; expected legacy`,
    );
  }
  if (
    !snapshot.config.envOverrides.includes("ATUIN_SYNC_ADDRESS") &&
    effectiveAddress !== target.requested
  ) {
    prompts.notify(
      `note: effective sync address is ${hostOf(effectiveAddress)} ` +
        `(requested ${hostOf(target.requested)})`,
      "info",
    );
  }

  return {
    snapshot,
    effectiveAddress,
    server: hostOf(effectiveAddress),
    configChanged,
  };
}

// ---------------------------------------------------------------------------
// Shared session finalization (save → remote verify → persist key)
// ---------------------------------------------------------------------------

export interface LoginSessionFinalization {
  /** Persist the auth material into meta.db — the legacy `session` key or
   *  the Hub `hub_session`/`hub_user_id` pair. Runs inside the rollback
   *  window opened by `snapshotAuthState`. */
  saveAuth(meta: MetaDb): void;
  /** Record-index client for remote key verification (`Token` or `Bearer`). */
  client: RemoteRecordClient;
  /** Credential sent on record requests (session token or Hub API token). */
  sessionToken: string;
  resolvedKey: ResolvedLoginKey;
}

export interface FinalizedLoginSession {
  key: AtuinKey;
  kind: LoginKeyKind;
  verified: RemoteKeyVerdict;
}

/**
 * Save the session, verify the resolved key against the remote record index,
 * run the wrong-key retry loop, and persist the key — the tail shared by the
 * legacy and Hub flows. Any failure after the session save restores the
 * prior auth keys exactly: no half-authenticated state is left behind.
 */
export async function finalizeLoginSession(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  input: LoginSessionFinalization,
): Promise<FinalizedLoginSession> {
  const { prompts } = deps;
  const meta = openMeta(deps, snapshot.config.metaDbPath);
  const priorAuth = snapshotAuthState(meta);
  let sessionSaved = false;
  try {
    input.saveAuth(meta);
    sessionSaved = true;

    // -- Remote key verification + persist ----------------------------------
    let verdict = await verifyKeyAgainstRemote(
      input.client,
      input.sessionToken,
      input.resolvedKey.key,
    );

    let finalKey = input.resolvedKey.key;
    let finalKind = input.resolvedKey.kind;

    if (verdict === "wrong-key") {
      if (input.resolvedKey.scripted) {
        // Upstream KeyRetry::Never: scripted keys get no retry prompt.
        throw accountError(
          "account.wrong-key",
          "ATUIN_ENCRYPTION_KEY does not match the server's data; session rolled back",
        );
      }
      const retried = await retryWrongKey(
        deps,
        input.client,
        input.sessionToken,
      );
      if (retried === undefined) {
        throw accountError(
          "account.wrong-key",
          "the encryption key did not match the server's data and no valid replacement was provided; session rolled back",
        );
      }
      // Keep the retried candidate even when its re-verify is unreachable:
      // it is the user's latest explicit key, while `resolvedKey` was already
      // proven wrong by the first verdict.
      finalKey = retried.key;
      finalKind = retried.kind;
      verdict = retried.verified;
    } else if (verdict === "unreachable") {
      prompts.notify(
        "could not verify the encryption key against the server (network problem); " +
          "login saved anyway — sync may fail until connectivity returns",
        "warning",
      );
    }

    await persistKey(deps, snapshot, finalKey);

    return { key: finalKey, kind: finalKind, verified: verdict };
  } catch (error) {
    if (sessionSaved) {
      try {
        restoreAuthState(meta, priorAuth);
      } catch (rollbackError) {
        prompts.notify(
          `could not fully roll back session state in meta.db: ${
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError)
          }`,
          "warning",
        );
      }
    }
    throw error;
  } finally {
    meta.close();
  }
}

// ---------------------------------------------------------------------------
// Shared legacy key-verification flow (login + register)
// ---------------------------------------------------------------------------

export interface SessionKeyFlowOptions {
  effectiveAddress: string;
  configChanged: boolean;
  /**
   * Obtain a session token from the sync server — `client.login` for
   * `/atuin:login`, `client.register` for `/atuin:register`.
   */
  createSession: (client: LegacySyncClient) => Promise<string>;
}

export interface SessionKeyFlowResult {
  /** How the encryption key was obtained. */
  key: LoginKeyKind;
  /** `remote` = verified; `unreachable` = finalized anyway (upstream). */
  keyVerified: "remote" | "unreachable";
}

/**
 * Shared back half of the legacy account flows: key resolution, remote key
 * verification with wrong-key retry, session persistence, and rollback on
 * failure — delegated to `finalizeLoginSession`. Registration enters this
 * exact flow after `POST /register` succeeds, per the spec's "successful
 * registration enters the same login/key verification flow".
 */
export async function runSessionKeyFlow(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  options: SessionKeyFlowOptions,
): Promise<SessionKeyFlowResult> {
  // -- Key resolution -------------------------------------------------------
  const resolvedKey = await resolveLoginKey(deps, snapshot);

  // Early persist-plan check: fail before any network/session work when the
  // resolved key obviously cannot be stored safely.
  const earlyPlan = planKeyPersist(deps, {
    keyPath: snapshot.config.keyPath,
    key: resolvedKey.key,
    recordStorePath: snapshot.config.recordStorePath,
  });
  if (earlyPlan.action === "error") {
    throw accountError(earlyPlan.code, earlyPlan.message);
  }

  // -- Session --------------------------------------------------------------
  const client = createLegacySyncClient({
    syncAddress: options.effectiveAddress,
    fetch: deps.fetch,
    ...(deps.networkTimeoutMs !== undefined
      ? { timeoutMs: deps.networkTimeoutMs }
      : {}),
  });
  const session = await options.createSession(client);

  const finalized = await finalizeLoginSession(deps, snapshot, {
    saveAuth: (meta) => saveSessionToken(meta, session),
    client,
    sessionToken: session,
    resolvedKey,
  });

  return {
    key: finalized.kind,
    keyVerified:
      finalized.verified === "unreachable" ? "unreachable" : "remote",
  };
}

// ---------------------------------------------------------------------------
// Legacy flow (username/password → POST /login → Token-auth record verify)
// ---------------------------------------------------------------------------

/**
 * Run the legacy credential + session flow for an already-prepared target.
 * Exported for the protocol dispatcher; `runLegacyLogin` wraps it with the
 * legacy-only protocol assertion.
 */
export async function runLegacySessionFlow(
  deps: AtuinLoginDeps,
  prepared: PreparedLogin,
): Promise<LegacyLoginResult> {
  const { prompts } = deps;
  const snapshot = prepared.snapshot;

  if (prepared.protocol !== "legacy") {
    throw accountError(
      "account.config",
      `effective sync protocol is "${prepared.protocol}"; expected legacy`,
    );
  }

  // -- Auth guard ----------------------------------------------------------
  if (snapshot.auth.state === "legacy") {
    throw accountError(
      "account.already-logged-in",
      "already logged in to this Atuin server; remove the session from meta.db or use the Atuin CLI to log out first",
    );
  }

  // -- Credentials ---------------------------------------------------------
  const usernameRaw = await prompts.text({ title: "Atuin username" });
  if (usernameRaw === undefined) throw cancelled();
  const username = usernameRaw.trim();
  if (username === "") {
    throw accountError("account.username-required", "username is required");
  }
  const password = await prompts.secret({
    title: "Atuin password",
    allowEmpty: true,
  });
  if (password === undefined) throw cancelled();

  // -- Shared key-verification flow ----------------------------------------
  const flow = await runSessionKeyFlow(deps, snapshot, {
    effectiveAddress: prepared.effectiveAddress,
    configChanged: prepared.configChanged,
    createSession: async (client) =>
      (await client.login(username, password)).session,
  });

  return {
    address: prepared.effectiveAddress,
    server: hostOf(prepared.effectiveAddress),
    protocol: "legacy",
    key: flow.key,
    keyVerified: flow.keyVerified,
    configChanged: prepared.configChanged,
  };
}

/**
 * Run the legacy login flow end to end. Throws `AtuinAccountError` on any
 * failure or cancellation; returns a secret-free result on success.
 *
 * Legacy-only: a target that resolves to the Hub protocol is rejected before
 * any config write — the protocol dispatcher (`runLogin`) routes Hub targets
 * to the Hub flow instead.
 */
export async function runLegacyLogin(
  deps: AtuinLoginDeps,
  options: LegacyLoginOptions = {},
): Promise<LegacyLoginResult> {
  const resolution = await resolveLoginTarget(deps, options);
  if (resolution.target.protocol === "hub") {
    throw accountError(
      "account.hub-unsupported",
      "the selected server uses the Hub protocol — Hub sign-in is handled by " +
        "the Hub login flow (/atuin:login detects it automatically)",
    );
  }
  return runWithLoginTarget(deps, resolution, (prepared) =>
    runLegacySessionFlow(deps, prepared),
  );
}
