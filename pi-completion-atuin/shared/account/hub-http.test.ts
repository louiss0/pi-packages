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

describe("loginWithPassword", () => {
  it("POSTs username/password/totp_code to /api/v0/login", async () => {
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(200, {
        session: "atapi_tok",
        auth: "hub",
        user_id: "user-1",
      }),
    );
    const client = clientWith(fetch);

    await expect(
      client.loginWithPassword({
        username: "alice",
        password: "pw1",
        totpCode: "123456",
      }),
    ).resolves.toEqual({
      status: "success",
      session: "atapi_tok",
      auth: "hub",
      userId: "user-1",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hub.example.com/api/v0/login");
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      username: "alice",
      password: "pw1",
      totp_code: "123456",
    });
  });

  it("omits totp_code when no code was supplied", async () => {
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(200, { session: "cli-sess", auth: "cli" }),
    );
    const client = clientWith(fetch);

    await expect(
      client.loginWithPassword({ username: "alice", password: "pw1" }),
    ).resolves.toEqual({
      status: "success",
      session: "cli-sess",
      auth: "cli",
    });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      username: "alice",
      password: "pw1",
    });
  });

  it("returns two-factor-required on 403 with code 2fa_required", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(403, {
        reason: "two-factor authentication required",
        code: "2fa_required",
      }),
    );
    const client = clientWith(fetch);
    await expect(
      client.loginWithPassword({ username: "a", password: "p" }),
    ).resolves.toEqual({ status: "two-factor-required" });
  });

  it("surfaces the Hub reason on a non-2fa 403", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(403, { reason: "account suspended", code: "banned" }),
    );
    const client = clientWith(fetch);
    await expect(
      client.loginWithPassword({ username: "a", password: "p" }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: "account suspended",
    });
  });

  it("maps 401 to invalid credentials", async () => {
    const { fetch } = makeFetch(() => jsonResponse(401, {}));
    const client = clientWith(fetch);
    await expect(
      client.loginWithPassword({ username: "a", password: "p" }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("invalid credentials"),
    });
  });

  it("maps other statuses to a Hub login status error", async () => {
    const { fetch } = makeFetch(() => jsonResponse(500, {}));
    const client = clientWith(fetch);
    await expect(
      client.loginWithPassword({ username: "a", password: "p" }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("500"),
    });
  });

  it("rejects a success body without a session token", async () => {
    const { fetch } = makeFetch(() => jsonResponse(200, { auth: "hub" }));
    const client = clientWith(fetch);
    await expect(
      client.loginWithPassword({ username: "a", password: "p" }),
    ).rejects.toMatchObject({ code: "account.auth-failed" });
  });

  it("wraps transport failures as account.http", async () => {
    const failing: HttpFetch = async () => {
      throw new Error("connection reset");
    };
    const client = clientWith(failing);
    await expect(
      client.loginWithPassword({ username: "a", password: "p" }),
    ).rejects.toMatchObject({ code: "account.http" });
  });
});

describe("registerAccount", () => {
  it("POSTs email/username/password to /api/v0/register", async () => {
    const { fetch, calls } = makeFetch(() =>
      jsonResponse(200, {
        session: "atapi_reg",
        auth: "hub",
        user_id: "user-2",
      }),
    );
    const client = clientWith(fetch);

    await expect(
      client.registerAccount({
        username: "alice",
        email: "alice@example.com",
        password: "pw1",
      }),
    ).resolves.toEqual({
      session: "atapi_reg",
      auth: "hub",
      userId: "user-2",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hub.example.com/api/v0/register");
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      email: "alice@example.com",
      username: "alice",
      password: "pw1",
    });
  });

  it("surfaces the Hub reason on rejection", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(400, { reason: "username already taken" }),
    );
    const client = clientWith(fetch);
    await expect(
      client.registerAccount({
        username: "alice",
        email: "a@b.c",
        password: "pw",
      }),
    ).rejects.toMatchObject({
      code: "account.register-failed",
      message: "username already taken",
    });
  });

  it("falls back to a status error without a reason body", async () => {
    const { fetch } = makeFetch(() => jsonResponse(500, {}));
    const client = clientWith(fetch);
    await expect(
      client.registerAccount({
        username: "alice",
        email: "a@b.c",
        password: "pw",
      }),
    ).rejects.toMatchObject({
      code: "account.register-failed",
      message: expect.stringContaining("500"),
    });
  });

  it("rejects a success body without a session token", async () => {
    const { fetch } = makeFetch(() => jsonResponse(200, {}));
    const client = clientWith(fetch);
    await expect(
      client.registerAccount({
        username: "alice",
        email: "a@b.c",
        password: "pw",
      }),
    ).rejects.toMatchObject({ code: "account.register-failed" });
  });
});

describe("changePassword", () => {
  it("PATCHes /api/v0/account/password on the hub endpoint with Bearer auth", async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(200, {}));
    const client = clientWith(fetch);

    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old-pw",
        newPassword: "new-pw",
      }),
    ).resolves.toEqual({ status: "success" });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://hub.example.com/api/v0/account/password");
    expect(call.method).toBe("PATCH");
    expect(call.headers["authorization"]).toBe("Bearer atapi_tok");
    const body = JSON.parse(call.body ?? "{}") as Record<string, unknown>;
    expect(body).toEqual({
      current_password: "old-pw",
      new_password: "new-pw",
    });
    expect(body).not.toHaveProperty("totp_code");
  });

  it("includes totp_code when a challenge answer is supplied", async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(200, {}));
    const client = clientWith(fetch);

    await client.changePassword("atapi_tok", {
      currentPassword: "old-pw",
      newPassword: "new-pw",
      totpCode: "123456",
    });

    expect(JSON.parse(calls[0]!.body ?? "{}")).toEqual({
      current_password: "old-pw",
      new_password: "new-pw",
      totp_code: "123456",
    });
  });

  it("returns two-factor-required on a coded 2fa_required response", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(403, {
        reason: "two-factor authentication required",
        code: "2fa_required",
      }),
    );
    const client = clientWith(fetch);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).resolves.toEqual({ status: "two-factor-required" });
  });

  it("fails with auth-failed on invalid_2fa_code", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(403, {
        reason: "the code is wrong",
        code: "invalid_2fa_code",
      }),
    );
    const client = clientWith(fetch);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
        totpCode: "000000",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("two-factor"),
    });
  });

  it("surfaces the Hub reason on other coded errors", async () => {
    const { fetch } = makeFetch(() =>
      jsonResponse(400, { reason: "new password is too weak" }),
    );
    const client = clientWith(fetch);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: "new password is too weak",
    });
  });

  it("maps a bare 401 to a wrong-current-password failure", async () => {
    const { fetch } = makeFetch(() => jsonResponse(401, {}));
    const client = clientWith(fetch);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("current password is incorrect"),
    });
  });

  it("maps a bare 403 to invalid login details", async () => {
    const { fetch } = makeFetch(() => jsonResponse(403, {}));
    const client = clientWith(fetch);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("invalid login details"),
    });
  });

  it("maps other statuses without an error body to a status failure", async () => {
    const { fetch } = makeFetch(() => jsonResponse(500, {}));
    const client = clientWith(fetch);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("500"),
    });
  });

  it("rejects a non-atapi token without any request", async () => {
    const { fetch, calls } = makeFetch(() => jsonResponse(200, {}));
    const client = clientWith(fetch);
    await expect(
      client.changePassword("cli-sess", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({ code: "account.auth-failed" });
    expect(calls).toHaveLength(0);
  });

  it("wraps transport failures as account.http", async () => {
    const failing: HttpFetch = async () => {
      throw new Error("connection reset");
    };
    const client = clientWith(failing);
    await expect(
      client.changePassword("atapi_tok", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({ code: "account.http" });
  });
});
