import { describe, expect, it } from "vitest";

import { hexToBytes, loadPasetoV4Vectors } from "../../test/crypto-fixtures";
import { AtuinCryptoError } from "./errors";
import { decryptV4Local, encryptV4Local } from "./paseto";

const vectors = loadPasetoV4Vectors().tests;
const localVectors = vectors.filter(
  (t) =>
    t.key !== undefined &&
    t.token !== undefined &&
    t.token.startsWith("v4.local."),
);
const encryptVectors = localVectors.filter((t) => !t["expect-fail"]);
const decryptableVectors = encryptVectors.filter(
  (t) => (t.footer ?? "") === "",
);
const footerVectors = encryptVectors.filter((t) => (t.footer ?? "") !== "");
const negativeVectors = vectors.filter(
  (t) => t["expect-fail"] && t.key !== undefined && t.token !== undefined,
);

function optionsFor(vector: {
  footer?: string;
  "implicit-assertion"?: string;
}) {
  const assertion = vector["implicit-assertion"] ?? "";
  const footer = vector.footer ?? "";
  return {
    assertion: assertion === "" ? undefined : assertion,
    footer: footer === "" ? undefined : footer,
  };
}

function expectCryptoError(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AtuinCryptoError);
    return;
  }
  expect.unreachable("expected AtuinCryptoError");
}

describe("encryptV4Local against official 4-E vectors", () => {
  it.each(encryptVectors)("produces $name", (vector) => {
    const key = hexToBytes(vector.key!);
    const nonce = hexToBytes(vector.nonce!);
    const token = encryptV4Local(vector.payload!, key, {
      ...optionsFor(vector),
      getRandomValues: (array) => {
        array.set(nonce);
        return array;
      },
    });
    expect(token).toBe(vector.token);
  });
});

describe("decryptV4Local against official vectors", () => {
  it.each(decryptableVectors)("decrypts $name payload", (vector) => {
    const payload = decryptV4Local(vector.token!, hexToBytes(vector.key!), {
      assertion: optionsFor(vector).assertion,
    });
    // paseto-ts returns the parsed JSON payload; the vectors' payloads are
    // JSON objects.
    expect(payload).toEqual(JSON.parse(vector.payload!));
  });

  it.each(footerVectors)(
    "rejects $name (non-empty footer; atuin never writes footers)",
    (vector) => {
      expectCryptoError(() =>
        decryptV4Local(vector.token!, hexToBytes(vector.key!)),
      );
    },
  );

  it.each(negativeVectors)("rejects $name", (vector) => {
    expectCryptoError(() =>
      decryptV4Local(vector.token!, hexToBytes(vector.key!), {
        assertion: optionsFor(vector).assertion,
      }),
    );
  });
});

describe("decryptV4Local structural checks", () => {
  const key = new Uint8Array(32).fill(1);

  it("rejects wrong version/purpose and malformed tokens", () => {
    for (const token of [
      "v3.local.abc",
      "v4.public.abc",
      "v4.secret.abc",
      "v4.local",
      "v4.local.",
      "v4.local.a.b.c",
      "not-a-token",
    ]) {
      expectCryptoError(() => decryptV4Local(token, key));
    }
  });

  it("accepts a trailing empty footer segment like upstream", () => {
    // Upstream `parse_raw_token` treats `v4.local.<payload>.` (empty fourth
    // segment) as no footer.
    const token = encryptV4Local('{"data":"eA"}', key);
    expect(decryptV4Local(`${token}.`, key)).toEqual({ data: "eA" });
  });
});
