import { describe, expect, it } from "vitest";

import {
  createSyncClient,
  type SyncFetch,
  type SyncFetchResponse,
} from "./client";
import type { SyncRecord } from "./wire";

const ADDR = "https://sync.example.com/";
const CAPS_URL = "https://sync.example.com/api/v0/capabilities";
const STATUS_URL = "https://sync.example.com/api/v0/record";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

/** Request bodies are JSON text except packfile blob PUTs (raw bytes). */
function bodyText(body: string | Uint8Array | undefined): string {
  if (body === undefined) return "";
  return typeof body === "string" ? body : new TextDecoder().decode(body);
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  url?: string,
): SyncFetchResponse {
  const lowered = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name) => lowered[name.toLowerCase()] ?? null },
    text: async () => text,
    bytes: async () => new TextEncoder().encode(text),
    ...(url !== undefined ? { url } : {}),
  };
}

function okJson(
  body: unknown,
  headers: Record<string, string> = {},
): SyncFetchResponse {
  return jsonResponse(200, body, { "atuin-version": "18.30.0", ...headers });
}

/** A fetch that routes by URL pathname and records every call. */
function routedFetch(
  routes: Record<
    string,
    (call: RecordedCall) => SyncFetchResponse | Promise<SyncFetchResponse>
  >,
): { fetch: SyncFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: SyncFetch = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    };
    calls.push(call);
    const path = new URL(url).pathname;
    const handler = routes[path];
    if (handler === undefined) {
      return jsonResponse(404, { reason: `no route for ${path}` });
    }
    return handler(call);
  };
  return { fetch: fetchImpl, calls };
}

function capsBody(
  version = "caps-v1",
  capabilities: Record<string, unknown> = {},
) {
  return { version, capabilities };
}

function makeClient(
  fetch: SyncFetch,
  options: {
    auth?: { scheme: "Bearer" | "Token"; token: string };
    extraHeaders?: Record<string, string>;
  } = {},
) {
  return createSyncClient({
    syncAddress: ADDR,
    auth: options.auth ?? { scheme: "Token", token: "session-token" },
    fetch,
    ...(options.extraHeaders !== undefined
      ? { extraHeaders: options.extraHeaders }
      : {}),
  });
}

const EMPTY_CAPS = () => okJson(capsBody());

describe("capabilities negotiation", () => {
  it("fetches capabilities eagerly and echoes the token as known-header", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () => okJson({ hosts: {} }),
    });
    const client = makeClient(fetch);
    await client.recordStatus();

    const capsCall = calls.find((c) => c.url === CAPS_URL);
    expect(capsCall).toBeDefined();
    expect(capsCall!.method).toBe("GET");
    expect(capsCall!.headers["authorization"]).toBe("Token session-token");
    // The capabilities fetch itself never carries the known-header.
    expect(capsCall!.headers["x-atuin-capabilities-known"]).toBeUndefined();

    const statusCall = calls.find((c) => c.url === STATUS_URL);
    expect(statusCall!.headers["x-atuin-capabilities-known"]).toBe("caps-v1");
    expect(statusCall!.headers["atuin-version"]).toBe("18.30.0");
    expect(statusCall!.headers["user-agent"]).toBe("atuin/18.30.0");
  });

  it("refreshes when the server advertises a newer token", async () => {
    let capsFetches = 0;
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": () => {
        capsFetches += 1;
        return okJson(capsBody(`caps-v${capsFetches}`));
      },
      "/api/v0/record": () =>
        okJson({ hosts: {} }, { "x-atuin-capabilities-available": "caps-v2" }),
      "/api/v0/record/next": () => okJson([]),
    });
    const client = makeClient(fetch);
    await client.recordStatus();
    // The advertised token triggered a refresh; the next request carries it.
    await client.records({ hostId: "h", tag: "t" }).fetchPage(0, 1);
    const pageCall = calls.find((c) => c.url.includes("/api/v0/record/next"));
    expect(pageCall!.headers["x-atuin-capabilities-known"]).toBe("caps-v2");
    expect(capsFetches).toBe(2);
  });

  it("getServerCapability returns advertised values and undefined otherwise", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": () =>
        okJson(
          capsBody("v", {
            "sh.atuin.server/records.page_size": { version: 1, page_size: 250 },
          }),
        ),
    });
    const client = makeClient(fetch);
    await expect(
      client.getServerCapability("sh.atuin.server/records.page_size"),
    ).resolves.toEqual({ version: 1, page_size: 250 });
    await expect(
      client.getServerCapability("missing"),
    ).resolves.toBeUndefined();
  });

  it("treats a failed capabilities fetch as unknown (defaults apply)", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": () => jsonResponse(500, "boom"),
      "/api/v0/record": () => okJson({ hosts: {} }),
    });
    const client = makeClient(fetch);
    await client.recordStatus();
    const statusCall = calls.find((c) => c.url === STATUS_URL);
    expect(statusCall!.headers["x-atuin-capabilities-known"]).toBeUndefined();
    await expect(
      client.getServerCapability("anything"),
    ).resolves.toBeUndefined();
  });
});

describe("recordStatus", () => {
  it("parses the index and keeps idx exact", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () =>
        okJson({
          hosts: {
            "00000000-0000-7000-8000-0000000000aa": {
              history: 7,
              "odd-tag": 1,
            },
          },
        }),
    });
    const client = makeClient(fetch);
    const index = await client.recordStatus();
    expect(index.hosts["00000000-0000-7000-8000-0000000000aa"]).toEqual({
      history: 7,
      "odd-tag": 1,
    });
  });

  it("rejects a response without atuin-version", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () => jsonResponse(200, { hosts: {} }),
    });
    const client = makeClient(fetch);
    await expect(client.recordStatus()).rejects.toMatchObject({
      kind: "remote-request",
      message: expect.stringContaining(
        "did not respond like an Atuin sync server",
      ),
    });
  });

  it("rejects a too-old server major version", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () =>
        jsonResponse(200, { hosts: {} }, { "atuin-version": "17.9.0" }),
    });
    const client = makeClient(fetch);
    await expect(client.recordStatus()).rejects.toMatchObject({
      kind: "remote-request",
      message: "could not sync records due to version mismatch",
    });
  });

  it("surfaces {reason} error bodies like upstream handle_resp_error", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () => jsonResponse(401, { reason: "unauthorized" }),
    });
    const client = makeClient(fetch);
    await expect(client.recordStatus()).rejects.toMatchObject({
      kind: "remote-request",
      message: expect.stringContaining("401 - unauthorized"),
    });
  });
});

describe("records endpoint", () => {
  const series = {
    hostId: "00000000-0000-7000-8000-0000000000aa",
    tag: "history",
  };

  // Raw JSON text: the timestamp is a u64 that JSON.stringify would round,
  // so the fixture spells the exact digits out.
  function recordJson(idx: number): string {
    return (
      `{"id":"018f3c2a-7b1e-7a3c-9f2d-1a2b3c4d5e6f","idx":${idx},` +
      `"host":{"id":"${series.hostId}","name":""},` +
      `"timestamp":1800000000123456789,"version":"v2","tag":"history",` +
      `"data":{"data":"v4.local.x","content_encryption_key":"{}"}}`
    );
  }

  it("fetchPage sends host/tag/start/count and parses records exactly", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record/next": () =>
        jsonResponse(200, `[${recordJson(4)}]`, { "atuin-version": "18.30.0" }),
    });
    const client = makeClient(fetch);
    const page = await client.records(series).fetchPage(4, 100);
    expect(page).toHaveLength(1);
    expect(page[0]!.idx).toBe(4);
    expect(page[0]!.timestampNs).toBe(1_800_000_000_123_456_789n);

    const call = calls.find((c) => c.url.includes("/api/v0/record/next"))!;
    const url = new URL(call.url);
    expect(url.searchParams.get("host")).toBe(series.hostId);
    expect(url.searchParams.get("tag")).toBe("history");
    expect(url.searchParams.get("start")).toBe("4");
    expect(url.searchParams.get("count")).toBe("100");
  });

  it("firstFrom returns the first record at/after start", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record/next": () => okJson([]),
    });
    const client = makeClient(fetch);
    await expect(client.records(series).firstFrom(10)).resolves.toBeUndefined();
  });

  it("does not require atuin-version on record pages (upstream page())", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record/next": () => jsonResponse(200, []),
    });
    const client = makeClient(fetch);
    await expect(client.records(series).fetchPage(0, 1)).resolves.toEqual([]);
  });
});

describe("postRecords", () => {
  function wireRecord(idx: number, raw = "v4.local.small"): SyncRecord {
    return {
      id: `00000000-0000-7000-8000-${String(idx).padStart(12, "0")}`,
      idx,
      hostId: "00000000-0000-7000-8000-0000000000aa",
      timestampNs: 1_700_000_000_000_000_000n,
      version: "v2",
      tag: "history",
      data: { raw, cek: "{}" },
    };
  }

  it("POSTs a JSON array of wire records", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": (call) => {
        if (call.method === "GET") return okJson({ hosts: {} });
        return okJson(null);
      },
    });
    const client = makeClient(fetch);
    const records = [wireRecord(0), wireRecord(1)];
    await client.postRecords(records);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe(STATUS_URL);
    expect(post.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(bodyText(post.body)) as Record<string, unknown>[];
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({ idx: 0, tag: "history" });
    expect(body[0]).toHaveProperty("host.id");
    expect(body[0]).toHaveProperty("data.content_encryption_key");
  });

  it("splits recursively on 413, lower indices first", async () => {
    const posts: string[] = [];
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": (call) => {
        if (call.method === "GET") return okJson({ hosts: {} });
        posts.push(bodyText(call.body));
        const count = (JSON.parse(bodyText(call.body)) as unknown[]).length;
        // Simulate a server that only accepts single-record posts.
        return count > 1 ? jsonResponse(413, "too large") : okJson(null);
      },
    });
    const client = makeClient(fetch);
    const records = [
      wireRecord(0),
      wireRecord(1),
      wireRecord(2),
      wireRecord(3),
    ];
    await client.postRecords(records);
    // 4 -> [0,1] + [2,3] -> each 413 -> singles. Order: 0,1 then 2,3.
    const attempts = posts.map((body) => {
      const parsed = JSON.parse(body) as { idx: number }[];
      return { size: parsed.length, firstIdx: parsed[0]!.idx };
    });
    expect(attempts).toEqual([
      { size: 4, firstIdx: 0 },
      { size: 2, firstIdx: 0 },
      { size: 1, firstIdx: 0 },
      { size: 1, firstIdx: 1 },
      { size: 2, firstIdx: 2 },
      { size: 1, firstIdx: 2 },
      { size: 1, firstIdx: 3 },
    ]);
  });

  it("splits before sending when ciphertext alone exceeds 2 MiB", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () => okJson(null),
    });
    const client = makeClient(fetch);
    const big = "x".repeat(1.5 * 1024 * 1024);
    const records = [
      wireRecord(0, big),
      wireRecord(1, big),
      wireRecord(2, "small"),
    ];
    await client.postRecords(records);
    const posts = calls.filter((c) => c.method === "POST");
    // First POST must already be a split (sum of raw > 2MiB => no attempt).
    const first = JSON.parse(bodyText(posts[0]!.body)) as { idx: number }[];
    expect(first.length).toBeLessThan(3);
    // Every posted body stays under the limit.
    for (const post of posts) {
      expect(
        Buffer.byteLength(bodyText(post.body), "utf8"),
      ).toBeLessThanOrEqual(
        2 * 1024 * 1024 + 4096, // json overhead slack for the single-record case
      );
    }
  });

  it("surfaces a 413 on a single record as an error", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () => jsonResponse(413, "too large"),
    });
    const client = makeClient(fetch);
    await expect(client.postRecords([wireRecord(0)])).rejects.toMatchObject({
      kind: "remote-request",
    });
  });
});

describe("auth", () => {
  it("sends Bearer for Hub tokens and Token for legacy", async () => {
    for (const [scheme, expected] of [
      ["Bearer", "Bearer hub-token"],
      ["Token", "Token legacy-token"],
    ] as const) {
      const { fetch, calls } = routedFetch({
        "/api/v0/capabilities": EMPTY_CAPS,
        "/api/v0/record": () => okJson({ hosts: {} }),
      });
      const client = makeClient(fetch, {
        auth: {
          scheme,
          token: scheme === "Bearer" ? "hub-token" : "legacy-token",
        },
      });
      await client.recordStatus();
      const statusCall = calls.find((c) => c.url === STATUS_URL)!;
      expect(statusCall.headers["authorization"]).toBe(expected);
    }
  });
});

describe("extra_headers redirect policy", () => {
  it("follows same-origin redirects when extra headers are configured", async () => {
    const seen: string[] = [];
    const fetchImpl: SyncFetch = async (url) => {
      seen.push(url);
      if (url === `${ADDR}api/v0/record`) {
        return jsonResponse(
          302,
          "",
          { location: "https://sync.example.com/api/v0/record/" },
          url,
        );
      }
      if (url === CAPS_URL) return okJson(capsBody());
      return jsonResponse(
        200,
        { hosts: {} },
        { "atuin-version": "18.30.0" },
        url,
      );
    };
    const client = makeClient(fetchImpl, { extraHeaders: { "x-custom": "v" } });
    await client.recordStatus();
    expect(seen).toEqual([
      CAPS_URL,
      `${ADDR}api/v0/record`,
      "https://sync.example.com/api/v0/record/",
    ]);
  });

  it("refuses cross-origin redirects when extra headers are configured", async () => {
    const fetchImpl: SyncFetch = async (url) => {
      if (url === `${ADDR}api/v0/record`) {
        return jsonResponse(
          302,
          "",
          { location: "https://evil.example.net/api/v0/record" },
          url,
        );
      }
      if (url === CAPS_URL) return okJson(capsBody());
      return jsonResponse(
        200,
        { hosts: {} },
        { "atuin-version": "18.30.0" },
        url,
      );
    };
    const client = makeClient(fetchImpl, { extraHeaders: { "x-custom": "v" } });
    await expect(client.recordStatus()).rejects.toMatchObject({
      kind: "remote-request",
      message: expect.stringContaining("cross-origin redirect"),
    });
  });

  it("sends extra headers on API requests but lets Atuin headers win", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/record": () => okJson({ hosts: {} }),
    });
    const client = makeClient(fetch, {
      extraHeaders: {
        "x-custom": "yes",
        authorization: "Token attacker",
        "atuin-version": "0.0.0",
      },
    });
    await client.recordStatus();
    const statusCall = calls.find((c) => c.url === STATUS_URL)!;
    expect(statusCall.headers["x-custom"]).toBe("yes");
    expect(statusCall.headers["authorization"]).toBe("Token session-token");
    expect(statusCall.headers["atuin-version"]).toBe("18.30.0");
  });
});

describe("downloadPackfile", () => {
  const MANIFEST_ID = "00000000-0000-7000-8000-0000000000f1";
  const PACKFILES_URL = `https://sync.example.com/api/v0/packfiles/${MANIFEST_ID}`;
  const BLOB = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]);

  function blobResponse(): SyncFetchResponse {
    return {
      status: 200,
      headers: { get: () => null },
      text: async () => "",
      bytes: async () => BLOB,
    };
  }

  it("fetches the presigned URL with auth, then the blob without it", async () => {
    const { fetch, calls } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      [`/api/v0/packfiles/${MANIFEST_ID}`]: () =>
        okJson({ download_url: "https://files.example.com/blob-1?sig=abc" }),
    });
    // The presigned URL lives on another origin — route it too, recording
    // the call so the header assertions below can inspect it.
    const wrapped: SyncFetch = async (url, init) => {
      if (url === "https://files.example.com/blob-1?sig=abc") {
        calls.push({ url, method: init.method, headers: init.headers });
        return blobResponse();
      }
      return fetch(url, init);
    };
    const client = makeClient(wrapped, {
      extraHeaders: { "x-custom": "yes" },
    });

    const blob = await client.downloadPackfile(MANIFEST_ID);

    expect([...blob]).toEqual([...BLOB]);
    const manifestCall = calls.find((c) => c.url === PACKFILES_URL)!;
    expect(manifestCall.method).toBe("GET");
    expect(manifestCall.headers["authorization"]).toBe("Token session-token");
    expect(manifestCall.headers["x-custom"]).toBe("yes");
    // The presigned fetch carries no Atuin auth or extra headers.
    const blobCall = calls[calls.length - 1]!;
    expect(blobCall.url).toBe("https://files.example.com/blob-1?sig=abc");
    expect(blobCall.headers["authorization"]).toBeUndefined();
    expect(blobCall.headers["x-custom"]).toBeUndefined();
  });

  it("surfaces manifest-endpoint failures as remote-request", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      [`/api/v0/packfiles/${MANIFEST_ID}`]: () =>
        jsonResponse(404, { reason: "no such packfile" }),
    });
    const client = makeClient(fetch);
    await expect(client.downloadPackfile(MANIFEST_ID)).rejects.toMatchObject({
      kind: "remote-request",
    });
  });

  it("rejects a malformed download_url", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      [`/api/v0/packfiles/${MANIFEST_ID}`]: () => okJson({ download_url: 42 }),
    });
    const client = makeClient(fetch);
    await expect(client.downloadPackfile(MANIFEST_ID)).rejects.toMatchObject({
      kind: "remote-request",
    });
  });

  it("surfaces presigned-fetch failures as remote-request", async () => {
    const { fetch } = routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      [`/api/v0/packfiles/${MANIFEST_ID}`]: () =>
        okJson({ download_url: "https://files.example.com/missing" }),
    });
    const wrapped: SyncFetch = async (url, init) => {
      if (url === "https://files.example.com/missing") {
        return jsonResponse(403, "expired");
      }
      return fetch(url, init);
    };
    const client = makeClient(wrapped);
    await expect(client.downloadPackfile(MANIFEST_ID)).rejects.toMatchObject({
      kind: "remote-request",
    });
  });
});

describe("uploadPackfile", () => {
  const MANIFEST_ID = "00000000-0000-7000-8000-0000000000f2";
  const PACKFILES_URL = "https://sync.example.com/api/v0/packfiles";
  const CONFIRM_URL = `https://sync.example.com/api/v0/packfiles/${MANIFEST_ID}/confirm`;
  const UPLOAD_URL = "https://files.example.com/upload/abc?sig=1";
  const BLOB = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 9, 8, 7]);
  const RECORD_IDS = [
    "00000000-0000-7000-8000-0000000000a1",
    "00000000-0000-7000-8000-0000000000a2",
  ];

  function uploadRoutes(
    overrides: Partial<
      Record<
        string,
        (call: RecordedCall) => SyncFetchResponse | Promise<SyncFetchResponse>
      >
    > = {},
  ) {
    return routedFetch({
      "/api/v0/capabilities": EMPTY_CAPS,
      "/api/v0/packfiles": (call) => {
        if (call.method === "POST") {
          return okJson({ upload_url: UPLOAD_URL });
        }
        return jsonResponse(404, { reason: "unexpected" });
      },
      "/upload/abc": () => okJson(null),
      [`/api/v0/packfiles/${MANIFEST_ID}/confirm`]: () => okJson(null),
      ...overrides,
    });
  }

  it("posts the descriptor, PUTs the blob without auth, then confirms", async () => {
    const { fetch, calls } = uploadRoutes();
    const client = makeClient(fetch, {
      extraHeaders: { "x-custom": "yes" },
    });

    await client.uploadPackfile(MANIFEST_ID, RECORD_IDS, BLOB);

    const descriptor = calls.find((c) => c.url === PACKFILES_URL)!;
    expect(descriptor.method).toBe("POST");
    expect(descriptor.headers["content-type"]).toBe("application/json");
    expect(descriptor.headers["authorization"]).toBe("Token session-token");
    expect(JSON.parse(bodyText(descriptor.body))).toEqual({
      manifest_id: MANIFEST_ID,
      records: RECORD_IDS,
      packfile_size_bytes: BLOB.length,
    });

    const put = calls.find((c) => c.url === UPLOAD_URL)!;
    expect(put.method).toBe("PUT");
    // The presigned PUT carries no Atuin auth or extra headers (upstream
    // `lfs_client`), and the raw blob bytes are the body.
    expect(put.headers["authorization"]).toBeUndefined();
    expect(put.headers["x-custom"]).toBeUndefined();
    expect(put.body).toBeInstanceOf(Uint8Array);
    expect([...(put.body as Uint8Array)]).toEqual([...BLOB]);

    const confirm = calls.find((c) => c.url === CONFIRM_URL)!;
    expect(confirm.method).toBe("POST");
    expect(confirm.headers["authorization"]).toBe("Token session-token");
    expect(confirm.body).toBeUndefined();

    // Order: descriptor -> blob PUT -> confirm.
    const order = [
      calls.indexOf(descriptor),
      calls.indexOf(put),
      calls.indexOf(confirm),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("surfaces descriptor failures as remote-request without touching the blob", async () => {
    const { fetch, calls } = uploadRoutes({
      "/api/v0/packfiles": () =>
        jsonResponse(400, { reason: "unknown manifest" }),
    });
    const client = makeClient(fetch);
    await expect(
      client.uploadPackfile(MANIFEST_ID, RECORD_IDS, BLOB),
    ).rejects.toMatchObject({ kind: "remote-request" });
    expect(calls.some((c) => c.url === UPLOAD_URL)).toBe(false);
    expect(calls.some((c) => c.url === CONFIRM_URL)).toBe(false);
  });

  it("rejects a malformed upload_url", async () => {
    const { fetch } = uploadRoutes({
      "/api/v0/packfiles": () => okJson({ upload_url: 42 }),
    });
    const client = makeClient(fetch);
    await expect(
      client.uploadPackfile(MANIFEST_ID, RECORD_IDS, BLOB),
    ).rejects.toMatchObject({ kind: "remote-request" });
  });

  it("surfaces presigned PUT failures as remote-request without confirming", async () => {
    const { fetch, calls } = uploadRoutes({
      "/upload/abc": () => jsonResponse(403, "expired signature"),
    });
    const client = makeClient(fetch);
    await expect(
      client.uploadPackfile(MANIFEST_ID, RECORD_IDS, BLOB),
    ).rejects.toMatchObject({ kind: "remote-request" });
    expect(calls.some((c) => c.url === CONFIRM_URL)).toBe(false);
  });
});
