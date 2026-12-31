import { describe, expect, it } from "vitest";

import type { HttpFetch, HttpResponse } from "./http";
import { createHubClient, hubShortCode, isHubApiToken } from "./hub-http";

const HUB = "https://hub.example.com/";
const SYNC = "https://sync.example.com/";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse {
  return {
    status,
    headers: {
      get: (name) => headers[name.toLowerCase()] ?? null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeFetch(
  handler: (
    url: string,
    init: { method: string },
  ) => HttpResponse | Promise<HttpResponse>,
): { fetch: HttpFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: HttpFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    return handler(url, init);
  };
  return { fetch, calls };
}

function clientWith(fetch: HttpFetch) {
  return createHubClient({
    hubEndpoint: HUB,
    syncAddress: SYNC,
    fetch,
  });
}

describe("isHubApiToken / hubShortCode", () => {
  it("requires the atapi_ prefix", () => {
    expect(isHubApiToken("atapi_abc")).toBe(true);
    expect(isHubApiToken("sess_abc")).toBe(false);
    expect(isHubApiToken("")).toBe(false);
  });

  it("shows the first eight characters like upstream", () => {
    expect(hubShortCode("abcdefgh-1234")).toBe("abcdefgh");
    expect(hubShortCode("short")).toBe("short");
  });
});

describe("requestCliCode", () => {
  it("POSTs the hostname and returns the code + approval URL", async () => {
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(200, { code: "code-1234-5678" }),
    );
    const client = clientWith(fetch);

    const session = await client.requestCliCode("my-host");

    expect(session.code).toBe("code-1234-5678");
    expect(session.authUrl).toBe(
      "https://hub.example.com/auth/cli?code=code-1234-5678",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hub.example.com/auth/cli/code");
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ hostname: "my-host" });
  });

  it("maps a Hub error body reason into the message", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(500, { reason: "hub is down" }),
    );
    const client = clientWith(fetch);
    await expect(client.requestCliCode("h")).rejects.toMatchObject({
      code: "account.http",
      message: expect.stringContaining("hub is down"),
    });
  });

  it("rejects a response without a code", async () => {
    const { fetch } = makeFetch(() => jsonResponse(200, {}));
    const client = clientWith(fetch);
    await expect(client.requestCliCode("h")).rejects.toMatchObject({
      code: "account.auth-failed",
    });
  });
});

describe("verifyCliCode", () => {
  it("treats 401 as pending like upstream", async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(401, {}));
    const client = clientWith(fetch);
    await expect(client.verifyCliCode("c")).resolves.toEqual({
      status: "pending",
    });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      "https://hub.example.com/auth/cli/verify?code=c",
    );
  });

  it("returns the token and user id on completion", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(200, { token: "atapi_tok", user_id: "user-1" }),
    );
    const client = clientWith(fetch);
    await expect(client.verifyCliCode("c")).resolves.toEqual({
      status: "complete",
      token: "atapi_tok",
      userId: "user-1",
    });
  });

  it("omits userId when the Hub does not send one", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(200, { token: "atapi_tok" }),
    );
    const client = clientWith(fetch);
    const poll = await client.verifyCliCode("c");
    expect(poll).toEqual({ status: "complete", token: "atapi_tok" });
  });

  it("surfaces the Hub's error field as failed", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(200, { error: "denied by user" }),
    );
    const client = clientWith(fetch);
    await expect(client.verifyCliCode("c")).resolves.toEqual({
      status: "failed",
      error: "denied by user",
    });
  });

  it("tolerates other HTTP errors and transport failures as pending", async () => {
    const { fetch } = makeFetch(() => jsonResponse(503, {}));
    const client = clientWith(fetch);
    await expect(client.verifyCliCode("c")).resolves.toEqual({
      status: "pending",
    });

    const failing: HttpFetch = async () => {
      throw new Error("connection reset");
    };
    const client2 = clientWith(failing);
    await expect(client2.verifyCliCode("c")).resolves.toEqual({
      status: "pending",
    });
  });
});

describe("verifyApiToken", () => {
  it("rejects non-atapi tokens without any request", async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(200, {}));
    const client = clientWith(fetch);
    await expect(client.verifyApiToken("sess_abc")).rejects.toMatchObject({
      code: "account.token-invalid",
    });
    expect(calls).toHaveLength(0);
  });

  it("GETs /api/v0/me with Bearer auth", async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(200, { id: "u" }));
    const client = clientWith(fetch);
    await expect(client.verifyApiToken("atapi_tok")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("https://hub.example.com/api/v0/me");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer atapi_tok");
  });

  it("maps 401 to auth-failed", async () => {
    const { fetch } = makeFetch(() => jsonResponse(401, {}));
    const client = clientWith(fetch);
    await expect(client.verifyApiToken("atapi_tok")).rejects.toMatchObject({
      code: "account.auth-failed",
    });
  });
});

describe("record endpoints", () => {
  it("recordStatus sends Bearer auth to the sync address", async () => {
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(200, { hosts: {} }, { "atuin-version": "18.30.0" }),
    );
    const client = clientWith(fetch);
    await client.recordStatus("atapi_tok");
    expect(calls[0]!.url).toBe("https://sync.example.com/api/v0/record");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer atapi_tok");
  });

  it("recordNext passes series params and requires atuin-version", async () => {
    const { fetch, calls } = makeFetch(
      () => jsonResponse(200, [], {}), // no atuin-version header
    );
    const client = clientWith(fetch);
    await expect(
      client.recordNext("atapi_tok", { host: "h", tag: "t" }, 0, 5),
    ).rejects.toMatchObject({ code: "account.version" });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v0/record/next");
    expect(url.searchParams.get("host")).toBe("h");
    expect(url.searchParams.get("tag")).toBe("t");
    expect(url.searchParams.get("start")).toBe("0");
    expect(url.searchParams.get("count")).toBe("5");
  });
});
