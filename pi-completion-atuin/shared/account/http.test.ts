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

describe("createLegacySyncClient.register", () => {
  it("checks the username then POSTs {email,username,password} to /register", async () => {
    const { fetch, calls } = fetchReturning(
      (() => {
        let n = 0;
        return () => {
          n += 1;
          // First call: GET /user/{username} → 404 (name available).
          // Second: POST /register → session.
          return n === 1
            ? jsonResponse(404, { reason: "not found" })
            : jsonResponse(200, { session: "reg-tok", auth: "cli" });
        };
      })(),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    const result = await client.register("alice", "a@b.c", "s3cret");
    expect(result.session).toBe("reg-tok");

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://sync.example.com/user/alice");
    expect((calls[0]!.init as { method: string }).method).toBe("GET");

    const post = calls[1]!;
    expect(post.url).toBe("https://sync.example.com/register");
    const init = post.init as {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(init.method).toBe("POST");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(init.headers["atuin-version"]).toBe("18.30.0");
    expect(JSON.parse(init.body)).toEqual({
      email: "a@b.c",
      username: "alice",
      password: "s3cret",
    });
  });

  it("fails with username-taken when GET /user/{username} succeeds", async () => {
    const { fetch, calls } = fetchReturning(jsonResponse(200, {}));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(
      client.register("alice", "a@b.c", "s3cret"),
    ).rejects.toMatchObject({ code: "account.username-taken" });
    // The register POST must never be attempted.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://sync.example.com/user/alice");
  });

  it("url-encodes the username in the availability check", async () => {
    const { fetch, calls } = fetchReturning(
      (() => {
        let n = 0;
        return () => {
          n += 1;
          return n === 1
            ? jsonResponse(404, {})
            : jsonResponse(200, { session: "tok" });
        };
      })(),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await client.register("a b/c", "a@b.c", "pw");
    expect(calls[0]!.url).toBe("https://sync.example.com/user/a%20b%2Fc");
  });

  it("surfaces {reason} errors from the register POST", async () => {
    const { fetch } = fetchReturning(
      (() => {
        let n = 0;
        return () => {
          n += 1;
          return n === 1
            ? jsonResponse(404, {})
            : jsonResponse(400, { reason: "email already registered" });
        };
      })(),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(
      client.register("alice", "a@b.c", "s3cret"),
    ).rejects.toMatchObject({
      code: "account.http",
      message: expect.stringContaining("email already registered"),
    });
  });

  it("rejects a register response without atuin-version or session", async () => {
    const { fetch } = fetchReturning(
      (() => {
        let n = 0;
        return () => {
          n += 1;
          return n === 1
            ? jsonResponse(404, {})
            : jsonResponse(200, { session: "x" }, {});
        };
      })(),
    );
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(
      client.register("alice", "a@b.c", "s3cret"),
    ).rejects.toMatchObject({ code: "account.version" });
  });
});

describe("createLegacySyncClient.changePassword", () => {
  it("PATCHes {address}/account/password with Token auth and no totp_code", async () => {
    const { fetch, calls } = fetchReturning(jsonResponse(200, {}));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com/atuin/",
      fetch,
    });
    await expect(
      client.changePassword("sess-1", {
        currentPassword: "old-pw",
        newPassword: "new-pw",
      }),
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://sync.example.com/atuin/account/password");
    const init = call.init as {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(init.method).toBe("PATCH");
    expect(init.headers["authorization"]).toBe("Token sess-1");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(init.headers["atuin-version"]).toBe("18.30.0");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).toEqual({
      current_password: "old-pw",
      new_password: "new-pw",
    });
    // Legacy servers have no TOTP support — the field is never sent.
    expect(body).not.toHaveProperty("totp_code");
  });

  it("maps 401 to a wrong-current-password auth failure", async () => {
    const { fetch } = fetchReturning(jsonResponse(401, {}));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(
      client.changePassword("sess-1", {
        currentPassword: "wrong",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("current password is incorrect"),
    });
  });

  it("maps 403 to invalid login details", async () => {
    const { fetch } = fetchReturning(jsonResponse(403, {}));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(
      client.changePassword("sess-1", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("invalid login details"),
    });
  });

  it("maps other statuses to an HTTP error", async () => {
    const { fetch } = fetchReturning(jsonResponse(500, {}));
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch,
    });
    await expect(
      client.changePassword("sess-1", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({ code: "account.http" });
  });

  it("wraps transport failures as account.http", async () => {
    const failing: HttpFetch = async () => {
      throw new Error("connection reset");
    };
    const client = createLegacySyncClient({
      syncAddress: "https://sync.example.com",
      fetch: failing,
    });
    await expect(
      client.changePassword("sess-1", {
        currentPassword: "old",
        newPassword: "new",
      }),
    ).rejects.toMatchObject({ code: "account.http" });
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
