import { describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import { baseSnapshot } from "../../test/snapshot-fixture";
import type { AtuinStateSnapshot } from "../state/types";
import {
  keyDisplayMaterial,
  resolveKeyDisplay,
  type KeyDisplayDeps,
} from "./key-display";

const KEY_A = AtuinKey.fromBytes(new Uint8Array(32).fill(11));

function snapshotWith(keyPath: string): AtuinStateSnapshot {
  const base = baseSnapshot();
  return {
    ...base,
    config: { ...base.config, keyPath },
  };
}

function deps(overrides: Partial<KeyDisplayDeps> = {}): KeyDisplayDeps {
  return {
    env: {},
    exists: () => false,
    readText: () => undefined,
    ...overrides,
  };
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe("keyDisplayMaterial", () => {
  it("produces a mnemonic that round-trips through fromUserInput", () => {
    const material = keyDisplayMaterial(KEY_A);
    const words = material.mnemonic.trim().split(/\s+/);
    expect(words).toHaveLength(24);
    expect(AtuinKey.fromUserInput(material.mnemonic).equals(KEY_A)).toBe(true);
  });

  it("produces a base64 view that decodes back to the same key", () => {
    const material = keyDisplayMaterial(KEY_A);
    expect(material.base64).toBe(KEY_A.encode());
    const decoded = AtuinKey.decode(material.base64);
    expect(decoded.equals(KEY_A)).toBe(true);
    // Also paste-able through the login key prompt path.
    expect(AtuinKey.fromUserInput(material.base64).equals(KEY_A)).toBe(true);
  });
});

describe("resolveKeyDisplay", () => {
  it("prefers the key file and reports its source", () => {
    const resolved = resolveKeyDisplay(
      deps({
        exists: (p) => p === "/k/key",
        readText: (p) => (p === "/k/key" ? KEY_A.encode() : undefined),
      }),
      snapshotWith("/k/key"),
    );
    expect(resolved.source).toBe("key-file");
    expect(resolved.envOverride).toBe(false);
    expect(
      AtuinKey.fromUserInput(resolved.material.mnemonic).equals(KEY_A),
    ).toBe(true);
  });

  it("falls back to ATUIN_ENCRYPTION_KEY when no key file exists", () => {
    const resolved = resolveKeyDisplay(
      deps({ env: { ATUIN_ENCRYPTION_KEY: KEY_A.encode() } }),
      snapshotWith("/k/key"),
    );
    expect(resolved.source).toBe("env");
    expect(resolved.envOverride).toBe(false);
    expect(AtuinKey.fromUserInput(resolved.material.base64).equals(KEY_A)).toBe(
      true,
    );
  });

  it("accepts a mnemonic in ATUIN_ENCRYPTION_KEY", () => {
    const resolved = resolveKeyDisplay(
      deps({ env: { ATUIN_ENCRYPTION_KEY: KEY_A.toMnemonic() } }),
      snapshotWith("/k/key"),
    );
    expect(resolved.source).toBe("env");
    expect(
      AtuinKey.fromUserInput(resolved.material.mnemonic).equals(KEY_A),
    ).toBe(true);
  });

  it("keeps the stored key when both file and env exist, flagging the override", () => {
    const other = AtuinKey.fromBytes(new Uint8Array(32).fill(99));
    const resolved = resolveKeyDisplay(
      deps({
        env: { ATUIN_ENCRYPTION_KEY: other.encode() },
        exists: (p) => p === "/k/key",
        readText: (p) => (p === "/k/key" ? KEY_A.encode() : undefined),
      }),
      snapshotWith("/k/key"),
    );
    expect(resolved.source).toBe("key-file");
    expect(resolved.envOverride).toBe(true);
    expect(
      AtuinKey.fromUserInput(resolved.material.mnemonic).equals(KEY_A),
    ).toBe(true);
  });

  it("throws account.key-missing when neither source exists", () => {
    expect(
      errorCode(() => resolveKeyDisplay(deps(), snapshotWith("/k/key"))),
    ).toBe("account.key-missing");
  });

  it("throws account.keyfile-invalid for an undecodable key file", () => {
    expect(
      errorCode(() =>
        resolveKeyDisplay(
          deps({
            exists: (p) => p === "/k/key",
            readText: (p) => (p === "/k/key" ? "not-a-key" : undefined),
          }),
          snapshotWith("/k/key"),
        ),
      ),
    ).toBe("account.keyfile-invalid");
  });

  it("throws account.key-invalid for an undecodable env key", () => {
    expect(
      errorCode(() =>
        resolveKeyDisplay(
          deps({ env: { ATUIN_ENCRYPTION_KEY: "!!!" } }),
          snapshotWith("/k/key"),
        ),
      ),
    ).toBe("account.key-invalid");
  });
});
