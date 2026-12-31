/**
 * Typed errors for the account/login flow. Codes are stable strings the
 * entrypoint maps to user-facing notifications; messages never contain
 * secrets (session tokens, passwords, keys, mnemonics).
 */

export type AtuinAccountErrorCode =
  /** User cancelled a prompt (Esc) or backed out of the flow. */
  | "account.cancelled"
  /** A daemon may be running (verified or unverifiable); direct mutation refused. */
  | "account.daemon-active"
  /** The selected server speaks the Hub protocol but this flow is legacy-only. */
  | "account.hub-unsupported"
  /** The resolved sync protocol does not match the requested login flow. */
  | "account.protocol-mismatch"
  /** A credential is not an `atapi_`-prefixed Hub API token. */
  | "account.token-invalid"
  /** The Hub reported the sign-in, token, or account-mutation attempt as
   *  failed (wrong credentials, rejected password change, bad TOTP code). */
  | "account.auth-failed"
  /** No session material exists for the configured sync protocol. */
  | "account.not-logged-in"
  /** Browser sign-in polling exceeded the ten-minute window. */
  | "account.auth-timeout"
  /** A legacy session already exists; logout first. */
  | "account.already-logged-in"
  /** The server address argument or prompt produced an invalid URL. */
  | "account.invalid-address"
  /** Username prompt returned empty. */
  | "account.username-required"
  /** `ATUIN_ENCRYPTION_KEY` or a typed key/mnemonic did not decode. */
  | "account.key-invalid"
  /** The on-disk key file exists but cannot be decoded. */
  | "account.keyfile-invalid"
  /** Writing the resolved key would strand records it cannot decrypt. */
  | "account.residual-records"
  /** Remote key verification failed and no valid key was supplied. */
  | "account.wrong-key"
  /** Interactive login requires the TUI (no prompt surface available). */
  | "account.headless"
  /** config.toml could not be read or written. */
  | "account.config"
  /** Network/HTTP failure talking to the sync server. */
  | "account.http"
  /** Server did not present a compatible `atuin-version` header. */
  | "account.version"
  /** The login request itself was rejected by the server. */
  | "account.login-failed"
  /** Registration found the username already in use (GET /user 2xx). */
  | "account.username-taken"
  /** The Hub rejected a direct `/api/v0/register` request. */
  | "account.register-failed"
  /** A required password prompt (register or change) returned empty. */
  | "account.password-required"
  /** A new-password confirmation did not match the first entry. */
  | "account.password-mismatch"
  /** No key file and no `ATUIN_ENCRYPTION_KEY` for `/atuin:key`. */
  | "account.key-missing"
  /** meta.db could not be opened or written. */
  | "account.meta"
  /** Key file or plaintext history deletion failed during logout. */
  | "account.local-state";

export class AtuinAccountError extends Error {
  readonly code: AtuinAccountErrorCode;

  constructor(
    code: AtuinAccountErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = "AtuinAccountError";
    this.code = code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export function accountError(
  code: AtuinAccountErrorCode,
  message: string,
  cause?: unknown,
): AtuinAccountError {
  return new AtuinAccountError(code, message, { cause });
}
