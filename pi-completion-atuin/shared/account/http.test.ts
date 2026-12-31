import { describe, expect, it } from "vitest";

import {
  appendUrlPath,
  createLegacySyncClient,
  type HttpFetch,
  type HttpResponse,
} from "./http";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = { "atuin-version": "18.30.0" },
): HttpResponse {
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function fetchReturning(response: HttpResponse | (() => HttpResponse)) {
  const calls: { url: string; init: unknown }[] = [];
  const fetch: HttpFetch = async (url, init) => {
    calls.push({ url, init });
    return typeof response === "function" ? response() : response;
  };
  return { fetch, calls };
}

describe("appendUrlPath", () => {
  it("appends to the sync address preserving path prefixes", () => {
    expect(appendUrlPath("https://api.atuin.sh", "login")).toBe(
      "https://api.atuin.sh/login",
    );
    expect(appendUrlPath("https://api.atuin.sh/", "login")).toBe(
      "https://api.atuin.sh/login",
    );
    expect(appendUrlPath("https://host.example/atuin/", "api/v0/record")).toBe(
      "https://host.example/atuin/api/v0/record",
    );
    expect(appendUrlPath("https://host.example/atuin//", "x")).toBe(
      "https://host.example/atuin/x",
    );
  });
});

describe("createLegacySyncClient.login", () => {
  it("POSTs credentials to {address}/login and returns the session", async () => {
    const { fetch, calls } = fetchReturning(
      jsonResponse(200, { session: "tok-abc", auth: "cli" }),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    const result = await client.login("alice", "s3cret");
    expect(result.session).toBe("tok-abc");

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://sync.example.com/login");
    const init = call.init as {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(init.method).toBe("POST");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(init.headers["atuin-version"]).toBe("18.30.0");
    expect(JSON.parse(init.body)).toEqual({
      username: "alice",
      password: "s3cret",
    });
    // totp_code must be absent (legacy has no 2FA).
    expect(JSON.parse(init.body)).not.toHaveProperty("totp_code");
  });

  it("surfaces server {reason} errors", async () => {
    const { fetch } = fetchReturning(
      jsonResponse(401, { reason: "invalid login details" }),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(client.login("a", "b")).rejects.toMatchObject({
      code: "account.http",
      message: expect.stringContaining("invalid login details"),
    });
  });

  it("rejects responses without an atuin-version header", async () => {
    const { fetch } = fetchReturning(jsonResponse(200, { session: "x" }, {}));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(client.login("a", "b")).rejects.toMatchObject({
      code: "account.version",
    });
  });

  it("rejects too-old server majors", async () => {
    const { fetch } = fetchReturning(
      jsonResponse(200, { session: "x" }, { "atuin-version": "17.0.0" }),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(client.login("a", "b")).rejects.toMatchObject({
      code: "account.version",
    });
  });

  it("rejects a login response without a session", async () => {
    const { fetch } = fetchReturning(jsonResponse(200, { auth: "cli" }));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(client.login("a", "b")).rejects.toMatchObject({
      code: "account.login-failed",
    });
  });
});

describe("recordStatus / recordNext", () => {
  it("sends the session token as `Authorization: Token <t>`", async () => {
    const { fetch, calls } = fetchReturning(jsonResponse(200, { hosts: {} }));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com/atuin/",
      fetch,
    });
    await client.recordStatus("sess-1");
    const call = calls[0]!;
    expect(call.url).toBe("https://sync.example.com/atuin/api/v0/record");
    const init = call.init as { headers: Record<string, string> };
    expect(init.headers["authorization"]).toBe("Token sess-1");
  });

  it("builds record/next with host, tag, start, count query params", async () => {
    const { fetch, calls } = fetchReturning(jsonResponse(200, []));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await client.recordNext("tok", { host: "h1", tag: "history" }, 0, 1);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v0/record/next");
    expect(url.searchParams.get("host")).toBe("h1");
    expect(url.searchParams.get("tag")).toBe("history");
    expect(url.searchParams.get("start")).toBe("0");
    expect(url.searchParams.get("count")).toBe("1");
  });
});
