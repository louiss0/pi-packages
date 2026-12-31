/**
 * Shared `node:fs`/`node:os` probes used by the production dependency
 * factories under `shared/`. Each helper swallows host errors and returns
 * `undefined`/`false` so callers degrade explicitly instead of throwing.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { hostname as osHostname, userInfo as osUserInfo } from "node:os";

/** Read a file as UTF-8; `undefined` when missing or unreadable. */
export function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Read a file as raw bytes; `undefined` when missing or unreadable. */
export function readBytesFile(path: string): Uint8Array | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

/** `fs.statSync().isFile()`-equivalent, following symlinks. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Canonicalize (realpath) a path; `undefined` when it cannot resolve. */
export function canonicalizePath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** `os.hostname()` result; `undefined` when the probe failed or is empty. */
export function probeHostname(): string | undefined {
  try {
    const value = osHostname();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** `os.userInfo().username`; `undefined` when the probe failed or is empty. */
export function probeUsername(): string | undefined {
  try {
    const value = osUserInfo().username;
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}
