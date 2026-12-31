/**
 * Minimal Hub-protocol client for the account flow, mirroring
 * `crates/atuin-client/src/hub.rs` + the `HubAuthClient` half of
 * `crates/atuin-client/src/auth.rs` at the pinned 18.30.x boundary.
 *
 * Two base URLs are involved, exactly like upstream:
 *
 * - `hubEndpoint` — the Hub auth/account API: `POST /auth/cli/code`,
 *   `POST /auth/cli/verify?code=…` (browser sign-in), `GET /api/v0/me`
 *   (API-token verification), `POST /api/v0/login` + `POST /api/v0/register`
 *   + `PATCH /api/v0/account/password` (password sign-in, registration,
 *   and change). For official origins this is always
 *   `https://hub.atuin.sh`; for a self-hosted Hub it is the configured
 *   `sync_address` (`Settings::hub_endpoint`).
 * - `syncAddress` — the record-sync API used by remote key verification:
 *   `GET /api/v0/record` and `GET /api/v0/record/next`, authenticated with
 *   `Authorization: Bearer <hub token>` (`AuthToken::Bearer`).
 *
 * Hub auth endpoints do not check the `atuin-version` response header
 * (upstream `hub.rs` never calls `ensure_version` there); the record
 * endpoints keep the same version check as the legacy client. The verify
 * poll is deliberately tolerant: the Hub answers 401 until the user
 * approves in the browser, and transient errors must not fail the flow —
 * they map to `pending`, matching upstream `HubAuthSession::poll`.
 */

import { AtuinAccountError, accountError } from "./errors";
import {
  appendUrlPath,
  ATUIN_PROTOCOL_VERSION,
  ATUIN_USER_AGENT,
  checkedResponse,
  ensureVersion,
  type HttpFetch,
  type HttpResponse,
} from "./http";

/** Prefix every Hub API token carries (`meta::HUB_TOKEN_PREFIX`). */
export const HUB_TOKEN_PREFIX = "atapi_";

/** `Settings::DEFAULT_HUB_URL` — the hosted Hub auth endpoint. */
export const DEFAULT_HUB_ENDPOINT = "https://hub.atuin.sh/";

const DEFAULT_TIMEOUT_MS = 30_000;

/** How much of the CLI code the approval page shows (`SHORT_CODE_LEN`). */
const SHORT_CODE_LEN = 8;

export function isHubApiToken(token: string): boolean {
  return token.startsWith(HUB_TOKEN_PREFIX);
}

/** The code prefix shown to the user for out-of-band verification. */
export function hubShortCode(code: string): string {
  return code.slice(0, SHORT_CODE_LEN);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HubVerifyPoll =
  | { status: "pending" }
  | { status: "complete"; token: string; userId?: string }
  | { status: "failed"; error: string };

/**
 * Session material returned by the Hub `login`/`register` endpoints,
 * mirroring upstream `LoginResponse`/`RegisterResponse` (`atuin_domain::api`).
 */
export interface HubSessionCredentials {
  session: string;
  /**
   * Upstream `auth` field: `"hub"` for Hub API tokens, `"cli"` for legacy
   * CLI session tokens; absent on servers that predate it.
   */
  auth?: string;
  /** The id of the user the session logs in, when the Hub said. */
  userId?: string;
}

/**
 * Outcome of `POST /api/v0/login`. A `2fa_required` challenge resolves to
 * `{status: "two-factor-required"}` so the caller can prompt for a TOTP
 * code and retry; every other outcome is success or a thrown
 * `AtuinAccountError` (upstream `AuthResponse`).
 */
export type HubPasswordLoginResult =
  | {
      status: "success";
      session: string;
      auth?: string;
      userId?: string;
    }
  | { status: "two-factor-required" };

/**
 * Outcome of `PATCH /api/v0/account/password`. A `2fa_required` challenge
 * resolves to `{status: "two-factor-required"}` so the caller can prompt
 * for a TOTP code and retry; every other outcome is success or a thrown
 * `AtuinAccountError` (upstream `MutateResponse`).
 */
export type HubPasswordChangeResult =
  | { status: "success" }
  | { status: "two-factor-required" };

export interface HubClientOptions {
  /** Hub auth/account API base (`hub_endpoint()` upstream). */
  hubEndpoint: string;
  /** Sync server base for Bearer-authenticated record requests. */
  syncAddress: string;
  fetch: HttpFetch;
  timeoutMs?: number;
  /** Aborts in-flight requests (login cancellation). */
  cancelSignal?: AbortSignal;
}

export interface HubClient {
  /** The Hub auth endpoint this client talks to (no secrets). */
  readonly hubEndpoint: string;
  /**
   * `POST /auth/cli/code` — start a browser sign-in. Returns the full code
   * (a credential — never log or display it) plus the approval URL that
   * carries it in the query, mirroring `HubAuthSession::start`.
   */
  requestCliCode(hostname: string): Promise<{ code: string; authUrl: string }>;
  /**
   * `POST /auth/cli/verify?code=…` — one poll. Never throws for transport or
   * HTTP problems: they map to `pending` like upstream `HubAuthSession::poll`.
   */
  verifyCliCode(code: string): Promise<HubVerifyPoll>;
  /**
   * `GET /api/v0/me` with `Authorization: Bearer` — verify an API token.
   * Throws `AtuinAccountError` on rejection or transport failure.
   */
  verifyApiToken(token: string): Promise<void>;
  /**
   * `POST /api/v0/login` — Hub username/password sign-in with an optional
   * TOTP code, mirroring `HubAuthClient::login` upstream. A `2fa_required`
   * challenge resolves to `{status: "two-factor-required"}` for the caller
   * to answer and retry; other failures throw `AtuinAccountError`.
   */
  loginWithPassword(input: {
    username: string;
    password: string;
    totpCode?: string;
  }): Promise<HubPasswordLoginResult>;
  /**
   * `POST /api/v0/register` — direct Hub registration, mirroring
   * `HubAuthClient::register` upstream. Throws `AtuinAccountError` on
   * rejection.
   */
  registerAccount(input: {
    username: string;
    email: string;
    password: string;
  }): Promise<HubSessionCredentials>;
  /**
   * `PATCH /api/v0/account/password` on `hubEndpoint` — Hub password
   * change, mirroring `HubAuthClient::change_password` upstream.
   * `token` must be an `atapi_`-prefixed Hub session token; other tokens
   * are rejected before any request is sent. A `2fa_required` challenge
   * resolves to `{status: "two-factor-required"}` for the caller to
   * answer and retry; other failures throw `AtuinAccountError`.
   */
  changePassword(
    token: string,
    input: {
      currentPassword: string;
      newPassword: string;
      totpCode?: string;
    },
  ): Promise<HubPasswordChangeResult>;
  /** `GET /api/v0/record` on `syncAddress` with Bearer auth. */
  recordStatus(token: string): Promise<unknown>;
  /** `GET /api/v0/record/next` on `syncAddress` with Bearer auth. */
  recordNext(
    token: string,
    series: { host: string; tag: string },
    start: number,
    count: number,
  ): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Best-effort `{reason}`/`{code}` extraction from a Hub error body. */
async function hubErrorReason(
  response: HttpResponse,
): Promise<string | undefined> {
  try {
    const parsed = (await response.json()) as {
      reason?: unknown;
      code?: unknown;
    };
    if (typeof parsed.reason === "string" && parsed.reason !== "") {
      return parsed.reason;
    }
    if (typeof parsed.code === "string" && parsed.code !== "") {
      return parsed.code;
    }
  } catch {
    // Not a JSON error body.
  }
  return undefined;
}

/**
 * Best-effort `{reason, code}` extraction matching upstream
 * `HubErrorResponse` (`auth.rs`): `reason` is a required string, so a body
 * without one does not deserialize and is treated as absent.
 */
async function hubErrorBody(
  response: HttpResponse,
): Promise<{ reason: string; code?: string } | undefined> {
  try {
    const parsed = (await response.json()) as {
      reason?: unknown;
      code?: unknown;
    };
    if (typeof parsed.reason !== "string" || parsed.reason === "") {
      return undefined;
    }
    return {
      reason: parsed.reason,
      ...(typeof parsed.code === "string" && parsed.code !== ""
        ? { code: parsed.code }
        : {}),
    };
  } catch {
    // Not a JSON error body.
    return undefined;
  }
}

/** Parse a Hub login/register success body into session credentials. */
async function hubSessionCredentials(
  response: HttpResponse,
  failure: {
    code: "account.auth-failed" | "account.register-failed";
    message: string;
  },
): Promise<HubSessionCredentials> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (error) {
    throw accountError(
      failure.code,
      "the Hub response could not be understood",
      error,
    );
  }
  const session = isPlainObject(parsed) ? parsed["session"] : undefined;
  if (typeof session !== "string" || session === "") {
    throw accountError(failure.code, failure.message);
  }
  const auth = isPlainObject(parsed) ? parsed["auth"] : undefined;
  const userId = isPlainObject(parsed) ? parsed["user_id"] : undefined;
  return {
    session,
    ...(typeof auth === "string" && auth !== "" ? { auth } : {}),
    ...(typeof userId === "string" && userId !== "" ? { userId } : {}),
  };
}

/** Mirror upstream `status_message` for Hub endpoints. */
function hubStatusError(
  status: number,
  reason: string | undefined,
): AtuinAccountError {
  if (status === 503) {
    return accountError(
      "account.http",
      "Service unavailable: check https://status.atuin.sh",
    );
  }
  if (status === 429) {
    return accountError(
      "account.http",
      "Rate limited; please wait before trying again",
    );
  }
  if (reason !== undefined) {
    return accountError("account.http", `Hub error: ${status} - ${reason}`);
  }
  return accountError(
    "account.http",
    `Hub request failed with status: ${status}`,
  );
}

export function createHubClient(options: HubClientOptions): HubClient {
  const { hubEndpoint, syncAddress, fetch: httpFetch } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cancelSignal = options.cancelSignal;

  function requestSignal(): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return cancelSignal !== undefined
      ? AbortSignal.any([timeout, cancelSignal])
      : timeout;
  }

  async function hubRequest(
    method: "GET" | "POST" | "PATCH",
    url: string,
    init: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<HttpResponse> {
    let response: HttpResponse;
    try {
      response = await httpFetch(url, {
        method,
        headers: {
          "user-agent": ATUIN_USER_AGENT,
          "atuin-version": ATUIN_PROTOCOL_VERSION,
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: requestSignal(),
      });
    } catch (error) {
      if (error instanceof AtuinAccountError) throw error;
      if (cancelSignal?.aborted === true) {
        throw accountError("account.cancelled", "login cancelled", error);
      }
      throw accountError(
        "account.http",
        `could not reach the Hub at ${hubEndpoint}: ${errorMessage(error)}`,
        error,
      );
    }
    return response;
  }

  /** Throw the mapped `AtuinAccountError` for a non-2xx Hub response. */
  async function checkedHubResponse(response: HttpResponse): Promise<void> {
    if (response.status >= 200 && response.status < 300) return;
    throw hubStatusError(response.status, await hubErrorReason(response));
  }

  return {
    hubEndpoint,

    async requestCliCode(hostname) {
      const url = appendUrlPath(hubEndpoint, "auth/cli/code");
      const response = await hubRequest("POST", url, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostname }),
      });
      await checkedHubResponse(response);

      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch (error) {
        throw accountError(
          "account.auth-failed",
          "the Hub sign-in response could not be understood",
          error,
        );
      }
      const code = isPlainObject(parsed) ? parsed["code"] : undefined;
      if (typeof code !== "string" || code === "") {
        throw accountError(
          "account.auth-failed",
          "the Hub did not return a sign-in code",
        );
      }

      const authUrl = new URL(appendUrlPath(hubEndpoint, "auth/cli"));
      authUrl.searchParams.set("code", code);
      return { code, authUrl: authUrl.toString() };
    },

    async verifyCliCode(code) {
      const url = new URL(appendUrlPath(hubEndpoint, "auth/cli/verify"));
      url.searchParams.set("code", code);

      let response: HttpResponse;
      try {
        response = await hubRequest("POST", url.toString());
      } catch {
        // Transport failure (incl. cancellation surfacing as a fetch abort):
        // upstream tolerates transient poll errors — stay pending. The
        // orchestrator's cancel check ends the loop on the next iteration.
        return { status: "pending" };
      }

      // The Hub answers 401 until the user authorizes in the browser.
      if (response.status === 401) return { status: "pending" };
      if (response.status < 200 || response.status >= 300) {
        return { status: "pending" };
      }

      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        return { status: "pending" };
      }
      if (!isPlainObject(parsed)) return { status: "pending" };

      const token = parsed["token"];
      const error = parsed["error"];
      const userId = parsed["user_id"];
      if (typeof token === "string" && token !== "") {
        return {
          status: "complete",
          token,
          ...(typeof userId === "string" && userId !== "" ? { userId } : {}),
        };
      }
      if (typeof error === "string" && error !== "") {
        return { status: "failed", error };
      }
      return { status: "pending" };
    },

    async verifyApiToken(token) {
      if (!isHubApiToken(token)) {
        throw accountError(
          "account.token-invalid",
          `that is not an Atuin Hub API token — API tokens start with "${HUB_TOKEN_PREFIX}"`,
        );
      }
      const url = appendUrlPath(hubEndpoint, "api/v0/me");
      const response = await hubRequest("GET", url, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (response.status === 401) {
        throw accountError(
          "account.auth-failed",
          "Atuin Hub rejected the API token — check that it's complete and hasn't been revoked",
        );
      }
      await checkedHubResponse(response);
      // A 2xx `/api/v0/me` accepts the token; the body is not needed.
    },

    async loginWithPassword(input) {
      const url = appendUrlPath(hubEndpoint, "api/v0/login");
      const body: Record<string, unknown> = {
        username: input.username,
        password: input.password,
      };
      // Upstream skips serializing `totp_code` when absent.
      if (input.totpCode !== undefined) {
        body["totp_code"] = input.totpCode;
      }

      const response = await hubRequest("POST", url, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const status = response.status;

      if (status >= 200 && status < 300) {
        const credentials = await hubSessionCredentials(response, {
          code: "account.auth-failed",
          message: "login response did not contain a session token",
        });
        return { status: "success", ...credentials };
      }

      // Upstream `HubAuthClient::login`: only a 403 carries the machine-
      // readable `code`; `2fa_required` asks the caller to retry with a
      // TOTP code, any other reason fails with that reason.
      if (status === 403) {
        const err = await hubErrorBody(response);
        if (err?.code === "2fa_required") {
          return { status: "two-factor-required" };
        }
        if (err !== undefined) {
          throw accountError("account.auth-failed", err.reason);
        }
      }
      if (status === 401) {
        throw accountError("account.auth-failed", "invalid credentials");
      }
      throw accountError(
        "account.auth-failed",
        `Hub login failed with status ${status}`,
      );
    },

    async registerAccount(input) {
      const url = appendUrlPath(hubEndpoint, "api/v0/register");
      const response = await hubRequest("POST", url, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: input.email,
          username: input.username,
          password: input.password,
        }),
      });
      const status = response.status;

      if (status >= 200 && status < 300) {
        return hubSessionCredentials(response, {
          code: "account.register-failed",
          message: "register response did not contain a session token",
        });
      }

      // Upstream `HubAuthClient::register`: any error body with a `reason`
      // fails with that reason, on any status.
      const err = await hubErrorBody(response);
      if (err !== undefined) {
        throw accountError("account.register-failed", err.reason);
      }
      throw accountError(
        "account.register-failed",
        `Hub registration failed with status ${status}`,
      );
    },

    async changePassword(token, input) {
      // Upstream requires a Hub API token before sending anything; a
      // legacy CLI session cannot drive this endpoint.
      if (!isHubApiToken(token)) {
        throw accountError(
          "account.auth-failed",
          "the stored session is not an Atuin Hub API token — run /atuin:login to re-authenticate",
        );
      }

      const url = appendUrlPath(hubEndpoint, "api/v0/account/password");
      const body: Record<string, unknown> = {
        current_password: input.currentPassword,
        new_password: input.newPassword,
      };
      // Upstream skips serializing `totp_code` when absent.
      if (input.totpCode !== undefined) {
        body["totp_code"] = input.totpCode;
      }

      const response = await hubRequest("PATCH", url, {
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const status = response.status;

      if (status >= 200 && status < 300) {
        return { status: "success" };
      }

      // Upstream `HubAuthClient::change_password`: a HubErrorResponse
      // body (`reason` required) drives the coded outcomes; without one
      // the bare status decides.
      const err = await hubErrorBody(response);
      if (err !== undefined) {
        if (err.code === "2fa_required") {
          return { status: "two-factor-required" };
        }
        if (err.code === "invalid_2fa_code") {
          throw accountError("account.auth-failed", "invalid two-factor code");
        }
        throw accountError("account.auth-failed", err.reason);
      }
      if (status === 401) {
        throw accountError(
          "account.auth-failed",
          "current password is incorrect",
        );
      }
      if (status === 403) {
        throw accountError("account.auth-failed", "invalid login details");
      }
      throw accountError(
        "account.auth-failed",
        `Hub password change failed with status ${status}`,
      );
    },

    async recordStatus(token) {
      const url = appendUrlPath(syncAddress, "api/v0/record");
      const response = await checkedResponse(
        await hubRequest("GET", url, {
          headers: { authorization: `Bearer ${token}` },
        }),
        url,
      );
      ensureVersion(response.headers, url);
      return response.json();
    },

    async recordNext(token, series, start, count) {
      const url = new URL(appendUrlPath(syncAddress, "api/v0/record/next"));
      url.searchParams.set("host", series.host);
      url.searchParams.set("tag", series.tag);
      url.searchParams.set("start", String(start));
      url.searchParams.set("count", String(count));
      const response = await checkedResponse(
        await hubRequest("GET", url.toString(), {
          headers: { authorization: `Bearer ${token}` },
        }),
        url.toString(),
      );
      ensureVersion(response.headers, url.toString());
      return response.json();
    },
  };
}
