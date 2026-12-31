/**
 * Loads the vendored crypto fixtures under `fixtures/` for tests. See
 * `fixtures/paseto/PROVENANCE.md` and the `provenance` blocks in the
 * `fixtures/atuin-crypto/*.json` files for sources.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
);

function loadJson<T>(relativePath: string): T {
  return JSON.parse(
    readFileSync(join(FIXTURES_DIR, relativePath), "utf8"),
  ) as T;
}

// --- Official PASETO v4 protocol vectors (paseto-standard/test-vectors) ---

export interface PasetoV4Vector {
  name: string;
  "expect-fail": boolean;
  key?: string;
  nonce?: string;
  token?: string;
  payload?: string | null;
  footer?: string;
  "implicit-assertion"?: string;
}

export interface PasetoVectorFile {
  name: string;
  tests: PasetoV4Vector[];
}

export function loadPasetoV4Vectors(): PasetoVectorFile {
  return loadJson<PasetoVectorFile>("paseto/v4.json");
}

// --- Official PASERK vectors ---

export interface PaserkKeyVector {
  name: string;
  "expect-fail": boolean;
  key: string;
  paserk: string;
}

export interface PaserkKeyIdVector {
  name: string;
  "expect-fail": boolean;
  key: string;
  paserk: string;
}

export interface PaserkWrapVector {
  name: string;
  "expect-fail": boolean;
  unwrapped: string;
  "wrapping-key": string;
  paserk: string;
}

export interface PaserkVectorFile {
  name: string;
  tests: PaserkKeyVector[] | PaserkKeyIdVector[] | PaserkWrapVector[];
}

export function loadPaserkKeyVectors(): PaserkVectorFile {
  return loadJson<PaserkVectorFile>("paseto/k4.local.json");
}

export function loadPaserkKeyIdVectors(): PaserkVectorFile {
  return loadJson<PaserkVectorFile>("paseto/k4.lid.json");
}

export function loadPaserkWrapVectors(): PaserkVectorFile {
  return loadJson<PaserkVectorFile>("paseto/k4.local-wrap.pie.json");
}

// --- Atuin-frozen fixtures ---

export interface GoldenRecordFixture {
  provenance: { source: string; ref: string; test: string; note: string };
  key: { encoding: string; hex: string };
  record: {
    id: string;
    idx: number;
    host: string;
    version: string;
    tag: string;
  };
  encrypted: { raw: string; cek: string };
  expectedPlaintext: { encoding: string; bytes: number[] };
}

export function loadGoldenRecord(): GoldenRecordFixture {
  return loadJson<GoldenRecordFixture>("atuin-crypto/golden-record.json");
}

export interface KeyEncodingsFixture {
  provenance: { source: string; ref: string; tests: string[]; note: string };
  key: { encoding: string; bytes: number[] };
  encodings: {
    "canonical-array16": string;
    "legacy-bin8": string;
    raw32?: string;
  };
  mnemonic: { note: string; phrase: string };
}

export function loadKeyEncodings(): KeyEncodingsFixture {
  return loadJson<KeyEncodingsFixture>("atuin-crypto/key-encodings.json");
}

/** Hex string -> bytes, for fixture keys. */
export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
