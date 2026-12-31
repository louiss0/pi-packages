/**
 * Minimal legacy-protocol sync client for the account flow, mirroring
 * `crates/atuin-client/src/api_client.rs` + `auth.rs` at the pinned 18.30.x
 * boundary:
 *
 * - `POST {sync_address}/login` — legacy username/password login (root-level
 *   route, not under `/api/v0/`).
 * - `PATCH {sync_address}/account/password` — legacy password change
 *   (`LegacyAuthClient::change_password` upstream; session-token auth, no
 *   TOTP support).
 * - `GET {sync_address}/api/v0/record` — remote record index used by key
 *   verification.
 * - `GET {sync_address}/api/v0/record/next?host&tag&start&count` — one page
 *   of encrypted records.
 *
 * Every response must carry an `atuin-version` header whose major version is
 * at least 18 (`ensure_version` upstream); a missing header means the URL is
 * not an Atuin sync server. Error bodies shaped like `{"reason": "…"}` are
 * surfaced; everything else falls back to status + body like upstream's
 * `handle_resp_error`.
 */

import { AtuinAccountError, accountError } from "./errors";

/** Pinned Atuin protocol version sent in `Atuin-Version`/`User-Agent`. */
export const ATUIN_PROTOCOL_VERSION = "18.30.0";
export const ATUIN_USER_AGENT = `atuin/${ATUIN_PROTOCOL_VERSION}`;
/** Minimum server major version accepted by `ensure_version`. */
const MIN_SERVER_MAJOR = 18;

const DEFAULT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Fetch surface (narrow, injectable)
// ---------------------------------------------------------------------------

export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface HttpRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type HttpFetch = (
  url: string,
  init: HttpRequestInit,
) => Promise<HttpResponse>;

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface LegacySyncClientOptions {
  syncAddress: string;
  fetch: HttpFetch;
  timeoutMs?: number;
}

export interface LegacySyncClient {
  login(username: string, password: string): Promise<{ session: string }>;
  /**
   * `PATCH {sync_address}/account/password` — legacy password change,
   * mirroring `LegacyAuthClient::change_password` upstream. The legacy
   * protocol has no TOTP support: the request never carries `totp_code`
   * and the outcome is a bare status match — upstream does not run
   * `ensure_version` or `handle_resp_error` on this endpoint.
   */
  changePassword(
    sessionToken: string,
    input: { currentPassword: string; newPassword: string },
  ): Promise<void>;
  /**
   * Legacy registration, mirroring upstream `api_client::register`:
   * `GET /user/{username}` first (a success means the name is taken), then
   * `POST /register` with `{email, username, password}`.
   */
  register(
    username: string,
    email: string,
    password: string,
  ): Promise<{ session: string }>;
  recordStatus(sessionToken: string): Promise<unknown>;
  recordNext(
    sessionToken: string,
    series: { host: string; tag: string },
    start: number,
    count: number,
  ): Promise<unknown>;
}

/**
 * Append path segments to a base URL the way upstream `UrlAppendExt::append`
 * does: trailing empty path segments are dropped, then segments are pushed.
 * Our segments are static literals, so plain pathname joining suffices.
 */
export function appendUrlPath(base: string, path: string): string {
  const url = new URL(base);
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/${path}`;
  return url.toString();
}

export function ensureVersion(
  headers: { get(name: string): string | null },
  url: string,
): void {
  const raw = headers.get("atuin-version");
  if (raw === null) {
    throw accountError(
      "account.version",
      `${url} did not respond like an Atuin sync server: its response has no ` +
        `atuin-version header. Check that the server address points at your ` +
        `sync server; if it does, the server is too old or unhealthy`,
    );
  }
  const major = Number.parseInt(raw, 10);
  if (!Number.isFinite(major) || major < MIN_SERVER_MAJOR) {
    throw accountError(
      "account.version",
      `sync server version mismatch: client ${ATUIN_PROTOCOL_VERSION}, ` +
        `server ${raw} — the server is too old for this client`,
    );
  }
}

/** Mirror upstream `handle_resp_error` for non-2xx responses. */
export async function checkedResponse(
  response: HttpResponse,
  url: string,
): Promise<HttpResponse> {
  const status = response.status;
  if (status === 503) {
    throw accountError(
      "account.http",
      "Service unavailable: check https://status.atuin.sh (or get in touch with your host)",
    );
  }
  if (status === 429) {
    throw accountError(
      "account.http",
      "Rate limited; please wait before doing that again",
    );
  }
  if (status < 200 || status >= 300) {
    const body = await response.text().catch(() => "");
    let reason: string | undefined;
    try {
      const parsed = JSON.parse(body) as { reason?: unknown };
      if (typeof parsed.reason === "string") reason = parsed.reason;
    } catch {
      // Not a JSON error body.
    }
    if (reason !== undefined) {
      throw accountError(
        "account.http",
        status < 500
          ? `Invalid request to the service at ${url}, ${status} - ${reason}.`
          : `There was an error with the atuin sync service at ${url}, server error ${status}: ${reason}.\nIf the problem persists, contact the host`,
      );
    }
    throw accountError(
      "account.http",
      `There was an error with the atuin sync service at ${url}, Status ${status}.\n` +
        `Response body: ${body}\nIf the problem persists, contact the host`,
    );
  }
  return response;
}

export function createLegacySyncClient(
  options: LegacySyncClientOptions,
): LegacySyncClient {
  const { syncAddress, fetch: httpFetch } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /** Transport + version headers only; the caller decides on status handling. */
  async function send(
    method: "GET" | "POST" | "PATCH",
    url: string,
    init: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<HttpResponse> {
    try {
      return await httpFetch(url, {
        method,
        headers: {
          "user-agent": ATUIN_USER_AGENT,
          "atuin-version": ATUIN_PROTOCOL_VERSION,
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof AtuinAccountError) throw error;
      throw accountError(
        "account.http",
        `could not reach the sync server at ${syncAddress}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      );
    }
  }

  async function request(
    method: "GET" | "POST" | "PATCH",
    url: string,
    init: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<HttpResponse> {
    return checkedResponse(await send(method, url, init), url);
  }

  return {
    async login(username, password) {
      const url = appendUrlPath(syncAddress, "login");
      const response = await request("POST", url, {
        headers: { "content-type": "application/json" },
        // `totp_code` is omitted: legacy servers have no 2FA support.
        body: JSON.stringify({ username, password }),
      });
      ensureVersion(response.headers, url);
      const parsed = (await response.json()) as {
        session?: unknown;
        auth?: unknown;
        user_id?: unknown;
      };
      if (typeof parsed.session !== "string" || parsed.session === "") {
        throw accountError(
          "account.login-failed",
          "login response did not contain a session token",
        );
      }
      return { session: parsed.session };
    },

    async register(username, email, password) {
      // Upstream probes `GET /user/{username}` first: any 2xx means the name
      // is taken and registration must not be attempted. The probe carries
      // no auth and is not version-checked upstream; transport failures
      // still abort.
      const probeUrl = appendUrlPath(
        syncAddress,
        `user/${encodeURIComponent(username)}`,
      );
      const probe = await send("GET", probeUrl);
      if (probe.status >= 200 && probe.status < 300) {
        throw accountError(
          "account.username-taken",
          `username "${username}" is already in use on ${syncAddress}`,
        );
      }

      const url = appendUrlPath(syncAddress, "register");
      const response = await request("POST", url, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, username, password }),
      });
      ensureVersion(response.headers, url);
      const parsed = (await response.json()) as {
        session?: unknown;
        auth?: unknown;
        user_id?: unknown;
      };
      if (typeof parsed.session !== "string" || parsed.session === "") {
        throw accountError(
          "account.login-failed",
          "register response did not contain a session token",
        );
      }
      return { session: parsed.session };
    },

    async changePassword(sessionToken, input) {
      const url = appendUrlPath(syncAddress, "account/password");
      const response = await send("PATCH", url, {
        headers: {
          authorization: `Token ${sessionToken}`,
          "content-type": "application/json",
        },
        // `totp_code` is omitted entirely: legacy servers have no 2FA
        // support (upstream serializes `None` with skip_serializing_if).
        body: JSON.stringify({
          current_password: input.currentPassword,
          new_password: input.newPassword,
        }),
      });

      // Upstream `LegacyAuthClient::change_password` matches bare status
      // codes — no version check, no error-body parsing.
      if (response.status === 200) return;
      if (response.status === 401) {
        throw accountError(
          "account.auth-failed",
          "current password is incorrect",
        );
      }
      if (response.status === 403) {
        throw accountError("account.auth-failed", "invalid login details");
      }
      throw accountError(
        "account.http",
        `password change failed: the server at ${syncAddress} returned ` +
          `status ${response.status}`,
      );
    },

    async recordStatus(sessionToken) {
      const url = appendUrlPath(syncAddress, "api/v0/record");
      const response = await request("GET", url, {
        headers: { authorization: `Token ${sessionToken}` },
      });
      ensureVersion(response.headers, url);
      return response.json();
    },

    async recordNext(sessionToken, series, start, count) {
      const url = new URL(appendUrlPath(syncAddress, "api/v0/record/next"));
      url.searchParams.set("host", series.host);
      url.searchParams.set("tag", series.tag);
      url.searchParams.set("start", String(start));
      url.searchParams.set("count", String(count));
      const response = await request("GET", url.toString(), {
        headers: { authorization: `Token ${sessionToken}` },
      });
      ensureVersion(response.headers, url.toString());
      return response.json();
    },
  };
}
