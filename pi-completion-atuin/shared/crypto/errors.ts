/**
 * Single error type for the Atuin encryption envelope. `code` is a stable,
 * machine-readable string mirroring the upstream Rust error variants so callers
 * (and tests) can distinguish failure modes without string matching.
 */
export class AtuinCryptoError extends Error {
  readonly code: string;

  constructor(code: string, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = "AtuinCryptoError";
    this.code = code;
  }
}
