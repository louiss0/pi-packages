/**
 * `/atuin:key` support: resolve the effective encryption key and produce
 * display material (mnemonic + canonical base64) for the masked overlay.
 *
 * Resolution order mirrors the rest of the account surface: the stored key
 * file at `config.keyPath` wins; `ATUIN_ENCRYPTION_KEY` is the scripted
 * fallback. Neither source existing is an error (`account.key-missing`) —
 * the command never generates or mutates a key.
 */

import { AtuinKey } from "../crypto/key";
import type { AtuinStateSnapshot } from "../state/types";
import { accountError } from "./errors";

export interface KeyDisplayDeps {
  env: Record<string, string | undefined>;
  exists(path: string): boolean;
  readText(path: string): string | undefined;
}

export interface AtuinKeyMaterial {
  /** 24-word BIP39 mnemonic — the default display encoding. */
  mnemonic: string;
  /** Canonical key-file encoding (base64 msgpack) — paste-able everywhere. */
  base64: string;
}

export function keyDisplayMaterial(key: AtuinKey): AtuinKeyMaterial {
  return { mnemonic: key.toMnemonic(), base64: key.encode() };
}

export type AtuinKeyDisplaySource = "key-file" | "env";

export interface AtuinKeyDisplayResolution {
  material: AtuinKeyMaterial;
  source: AtuinKeyDisplaySource;
  /** `ATUIN_ENCRYPTION_KEY` is set — the overlay warns it is ignored. */
  envOverride: boolean;
}

function decodeKeyFile(deps: KeyDisplayDeps, keyPath: string): AtuinKey {
  const text = deps.readText(keyPath);
  if (text === undefined) {
    throw accountError(
      "account.keyfile-invalid",
      `key file at ${keyPath} could not be read`,
    );
  }
  try {
    return AtuinKey.decode(text);
  } catch (error) {
    throw accountError(
      "account.keyfile-invalid",
      `key file at ${keyPath} cannot be decoded`,
      error,
    );
  }
}

function decodeEnvKey(deps: KeyDisplayDeps): AtuinKey {
  const raw = deps.env["ATUIN_ENCRYPTION_KEY"];
  try {
    return AtuinKey.fromUserInput(raw ?? "");
  } catch (error) {
    throw accountError(
      "account.key-invalid",
      "ATUIN_ENCRYPTION_KEY is set but is not a valid key or mnemonic",
      error,
    );
  }
}

/**
 * Resolve the key `/atuin:key` displays. Key file first (it is what decrypts
 * local records and what logout deletes); env var only when no key file
 * exists. `envOverride` reports a set-but-shadowed `ATUIN_ENCRYPTION_KEY`.
 */
export function resolveKeyDisplay(
  deps: KeyDisplayDeps,
  snapshot: AtuinStateSnapshot,
): AtuinKeyDisplayResolution {
  const envRaw = deps.env["ATUIN_ENCRYPTION_KEY"];
  const envSet = envRaw !== undefined && envRaw.trim() !== "";
  const keyPath = snapshot.config.keyPath;

  if (deps.exists(keyPath)) {
    return {
      material: keyDisplayMaterial(decodeKeyFile(deps, keyPath)),
      source: "key-file",
      envOverride: envSet,
    };
  }

  if (envSet) {
    return {
      material: keyDisplayMaterial(decodeEnvKey(deps)),
      source: "env",
      envOverride: false,
    };
  }

  throw accountError(
    "account.key-missing",
    `no encryption key found — expected a key file at ${keyPath} or ATUIN_ENCRYPTION_KEY`,
  );
}
