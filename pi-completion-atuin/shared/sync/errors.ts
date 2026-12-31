/**
 * Sync-layer errors — the TypeScript mirror of upstream `SyncError`
 * (`crates/atuin-sync/src/sync/mod.rs`). Kinds are stable strings so callers
 * can branch without `instanceof` across module boundaries.
 */

export type SyncErrorKind =
  /** The local store is ahead of the remote, but for another host. */
  | "local-ahead-other-host"
  /** An issue with the local database occurred. */
  | "local-store"
  /** Something has gone wrong with the sync logic. */
  | "logic"
  /** Operational error. */
  | "operational"
  /** A request to the sync server failed. */
  | "remote-request"
  /** The encryption key does not match the data on the server. */
  | "wrong-key"
  /** Sync mode is `off`. */
  | "disabled";

export class SyncError extends Error {
  readonly kind: SyncErrorKind;

  constructor(kind: SyncErrorKind, message: string, cause?: unknown) {
    super(message);
    this.name = "SyncError";
    this.kind = kind;
    if (cause !== undefined) this.cause = cause;
  }
}

export function syncError(
  kind: SyncErrorKind,
  message: string,
  cause?: unknown,
): SyncError {
  return new SyncError(kind, message, cause);
}

/** The upstream `WrongKey` message, verbatim. */
export const WRONG_KEY_MESSAGE =
  "the encryption key on this machine does not match the data on the server. " +
  "this usually means a new machine was set up without copying the existing " +
  "key. to fix: run `atuin key` on a machine that already syncs correctly, " +
  "then run `atuin store rekey <key>` on this machine with the value from " +
  "the other machine";

export const DISABLED_MESSAGE =
  "sync is disabled: set `mode` under `[sync]` to `full`, `upload`, or " +
  "`download` to sync";

export function isSyncErrorKind(
  error: unknown,
  kind: SyncErrorKind,
): error is SyncError {
  return error instanceof SyncError && error.kind === kind;
}
