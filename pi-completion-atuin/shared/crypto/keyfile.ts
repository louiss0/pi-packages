/**
 * Key-file persistence mirroring upstream `Key::try_load_from_path`,
 * `try_write_path`, `overwrite_path`, and `try_load_or_generate`.
 *
 * Writes go through a uniquely-named temp file in the same directory, are
 * fsynced, then moved into place without clobbering an existing key — so a
 * concurrent reader never observes a partial or empty key file, and two
 * racing generators converge on whichever key landed first. Files are
 * owner-only (`0o600`) on unix.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { AtuinCryptoError } from "./errors";
import { AtuinKey } from "./key";
import { secureRandomBytes, type RandomBytesFn } from "./random";

const KEY_FILE_MODE = 0o600;
const IS_WINDOWS = process.platform === "win32";

function keyFileError(
  code: string,
  message: string,
  cause?: unknown,
): AtuinCryptoError {
  return new AtuinCryptoError(
    code,
    message,
    cause === undefined ? undefined : { cause },
  );
}

function ioError(error: unknown): AtuinCryptoError {
  return keyFileError("keyfile.io", "key file I/O failed", error);
}

/** Load and decode the key at `path`; `keyfile.no-entry` if absent. */
export function loadKeyFile(path: string): AtuinKey {
  if (!existsSync(path)) {
    throw keyFileError("keyfile.no-entry", `no key file at ${path}`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw ioError(error);
  }
  try {
    return AtuinKey.decode(text);
  } catch (error) {
    throw keyFileError(
      "keyfile.decoding",
      "key file content is undecodable",
      error,
    );
  }
}

let tempCounter = 0;

function tempPathFor(path: string): string {
  // `.key.atuin-tmp.{pid}.{counter}.{i}` in the same directory, mirroring
  // upstream naming so concurrent writers never collide.
  const dir = dirname(path);
  const name = path.split(/[\\/]/).pop() ?? "key";
  const base = join(dir, `.${name}.atuin-tmp.${process.pid}.${tempCounter++}`);
  return base;
}

function writeAll(fd: number, data: string): void {
  const buf = Buffer.from(data, "utf8");
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

/**
 * Write `key` to `path` without replacing an existing file. Throws
 * `keyfile.already-exists` if a key file is already present.
 */
export function storeKeyFile(path: string, key: AtuinKey): void {
  const encoded = key.encode();

  // Phase 1: temp file + fsync + noclobber move (hard link; renameat2
  // RENAME_NOREPLACE has no Node equivalent). The parent directory must
  // already exist, as upstream.
  let tmp: string | undefined;

  for (let i = 0; i < 1000; i++) {
    const candidate = `${tempPathFor(path)}.${i}`;
    let fd: number;
    try {
      fd = openSync(candidate, "wx", KEY_FILE_MODE);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      throw ioError(error);
    }
    tmp = candidate;
    try {
      writeAll(fd, encoded);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try {
        unlinkSync(tmp);
      } catch {
        // best effort temp cleanup
      }
      tmp = undefined;
      throw ioError(error);
    }
    closeSync(fd);
    break;
  }
  if (tmp === undefined) {
    throw keyFileError(
      "keyfile.temp-exhausted",
      "could not create a temp key file",
    );
  }
  const tmpPath = tmp;

  try {
    linkSync(tmpPath, path);
    unlinkSync(tmpPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      unlinkSync(tmpPath);
      throw keyFileError("keyfile.already-exists", "key file already exists");
    }
    // Hard links unsupported (e.g. FAT32/exFAT, some network FS): fall through
    // to direct create-new below, matching upstream's Unsupported fallback.
    if (
      !["EXDEV", "EPERM", "ENOSYS", "EOPNOTSUPP", "ENOTSUP"].includes(
        code ?? "",
      )
    ) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // best effort temp cleanup
      }
      throw ioError(error);
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // best effort temp cleanup
    }
  }

  // Phase 2 fallback: create_new + write directly (tiny race window, same as
  // upstream — never overwrites an existing file).
  let fd: number;
  try {
    fd = openSync(path, "wx", KEY_FILE_MODE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw keyFileError("keyfile.already-exists", "key file already exists");
    }
    throw ioError(error);
  }
  try {
    writeAll(fd, encoded);
    fsyncSync(fd);
  } catch (error) {
    throw ioError(error);
  } finally {
    closeSync(fd);
  }
}

/**
 * Load the key at `path`, generating and storing a fresh one if absent.
 * If a concurrent writer wins the race, the key it stored is adopted.
 */
export function loadOrGenerateKeyFile(
  path: string,
  randomBytes: RandomBytesFn = secureRandomBytes,
): AtuinKey {
  try {
    return loadKeyFile(path);
  } catch (error) {
    if (
      !(error instanceof AtuinCryptoError) ||
      error.code !== "keyfile.no-entry"
    ) {
      throw error;
    }
  }
  const key = AtuinKey.generate(randomBytes);
  try {
    storeKeyFile(path, key);
    return key;
  } catch (error) {
    if (
      error instanceof AtuinCryptoError &&
      error.code === "keyfile.already-exists"
    ) {
      // Lost the race: adopt whatever landed on disk.
      return loadKeyFile(path);
    }
    throw error;
  }
}

/**
 * Write `key` to `path`, replacing any existing file (key rotation).
 * Upstream notes the same partial-write race as `overwrite_path`; callers
 * re-encrypt the store before rotating so a torn write is recoverable.
 */
export function overwriteKeyFile(path: string, key: AtuinKey): void {
  let fd: number;
  try {
    fd = openSync(path, "w", KEY_FILE_MODE);
  } catch (error) {
    throw ioError(error);
  }
  try {
    writeAll(fd, key.encode());
    fsyncSync(fd);
  } catch (error) {
    throw ioError(error);
  } finally {
    closeSync(fd);
  }
  if (!IS_WINDOWS) {
    try {
      chmodSync(path, KEY_FILE_MODE);
    } catch (error) {
      throw ioError(error);
    }
  }
}
