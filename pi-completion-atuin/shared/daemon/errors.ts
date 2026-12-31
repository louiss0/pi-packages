/**
 * Error type for the Atuin daemon IPC layer (`shared/daemon/`).
 *
 * Codes describe *where* verification or the call failed so callers can
 * fail closed appropriately: `not-running` means the direct backend may
 * proceed, everything else means the daemon state could not be verified and
 * mutations must not proceed silently.
 */

export type AtuinDaemonErrorCode =
  /** Transport location refused before connecting (e.g. in-use socket guard). */
  | "daemon.no-address"
  /** The located address has no listener — no daemon is running there. */
  | "daemon.not-running"
  /**
   * Something answered, but it is not a verified pinned 18.30.x Atuin daemon
   * build: wrong/unsupported build, missing or malformed build metadata, a
   * non-Atuin gRPC service, or a pre-build-exchange daemon.
   */
  | "daemon.unsupported"
  /** The handshake could not complete (timeout, mid-handshake failure). */
  | "daemon.unreachable"
  /** An RPC on a verified daemon session failed. */
  | "daemon.rpc"
  /** Caller supplied arguments the wire layer cannot encode. */
  | "daemon.invalid-input";

export class AtuinDaemonError extends Error {
  readonly code: AtuinDaemonErrorCode;
  /** gRPC status code when the failure came from a call (`daemon.rpc`). */
  readonly grpcCode?: number;
  /** The build string the peer announced, when one was observed. */
  readonly daemonBuild?: string;

  constructor(
    code: AtuinDaemonErrorCode,
    message: string,
    options?: { grpcCode?: number; daemonBuild?: string; cause?: unknown },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : {},
    );
    this.name = "AtuinDaemonError";
    this.code = code;
    if (options?.grpcCode !== undefined) {
      this.grpcCode = options.grpcCode;
    }
    if (options?.daemonBuild !== undefined) {
      this.daemonBuild = options.daemonBuild;
    }
  }
}

export function isAtuinDaemonError(error: unknown): error is AtuinDaemonError {
  return error instanceof AtuinDaemonError;
}
