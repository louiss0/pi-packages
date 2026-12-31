import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinCryptoError } from "./errors";
import { AtuinKey } from "./key";
import {
  loadKeyFile,
  loadOrGenerateKeyFile,
  overwriteKeyFile,
  storeKeyFile,
} from "./keyfile";

let dir: string;
let keyPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-keyfile-test-"));
  keyPath = join(dir, "key");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function expectCryptoError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AtuinCryptoError);
    expect((error as AtuinCryptoError).code).toBe(code);
    return;
  }
  expect.unreachable(`expected AtuinCryptoError(${code})`);
}

describe("storeKeyFile / loadKeyFile", () => {
  it("stores and loads the canonical encoding", () => {
    const key = AtuinKey.generate();
    storeKeyFile(keyPath, key);
    expect(readFileSync(keyPath, "utf8")).toBe(key.encode());
    expect(loadKeyFile(keyPath).equals(key)).toBe(true);
  });

  it("refuses to overwrite an existing key file", () => {
    const first = AtuinKey.generate();
    const second = AtuinKey.generate();
    storeKeyFile(keyPath, first);
    expectCryptoError(
      () => storeKeyFile(keyPath, second),
      "keyfile.already-exists",
    );
    // The original key is untouched.
    expect(loadKeyFile(keyPath).equals(first)).toBe(true);
  });

  it("leaves no temporary files behind", () => {
    storeKeyFile(keyPath, AtuinKey.generate());
    expect(readdirSync(dir)).toEqual(["key"]);
  });

  it("reports keyfile.no-entry for a missing file", () => {
    expectCryptoError(() => loadKeyFile(keyPath), "keyfile.no-entry");
  });

  it("wraps undecodable content as keyfile.decoding", () => {
    writeFileSync(keyPath, "this is not a key");
    expectCryptoError(() => loadKeyFile(keyPath), "keyfile.decoding");
  });

  it("is owner-only on unix", () => {
    if (process.platform === "win32") {
      return;
    }
    storeKeyFile(keyPath, AtuinKey.generate());
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });
});

describe("loadOrGenerateKeyFile", () => {
  it("generates, stores, and returns a key when missing", () => {
    const key = loadOrGenerateKeyFile(keyPath);
    expect(loadKeyFile(keyPath).equals(key)).toBe(true);
  });

  it("is idempotent — a second call returns the stored key", () => {
    const first = loadOrGenerateKeyFile(keyPath);
    const second = loadOrGenerateKeyFile(keyPath);
    expect(second.equals(first)).toBe(true);
  });
});

describe("overwriteKeyFile", () => {
  it("replaces an existing key (rotation)", () => {
    const oldKey = AtuinKey.generate();
    const newKey = AtuinKey.generate();
    storeKeyFile(keyPath, oldKey);
    overwriteKeyFile(keyPath, newKey);
    expect(loadKeyFile(keyPath).equals(newKey)).toBe(true);
  });

  it("creates the file when missing", () => {
    const key = AtuinKey.generate();
    overwriteKeyFile(keyPath, key);
    expect(loadKeyFile(keyPath).equals(key)).toBe(true);
  });

  it("tightens permissions on an over-permissive existing file", () => {
    if (process.platform === "win32") {
      return;
    }
    writeFileSync(keyPath, "stale");
    chmodSync(keyPath, 0o644);
    overwriteKeyFile(keyPath, AtuinKey.generate());
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });
});
