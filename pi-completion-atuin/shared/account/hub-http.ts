/**
 * Minimal Hub-protocol client for the account flow, mirroring
 * `crates/atuin-client/src/hub.rs` + the `HubAuthClient` half of
 * `crates/atuin-client/src/auth.rs` at the pinned 18.30.x boundary.
 *
 * Two base URLs are involved, exactly like upstream:
 *
 * - `hubEndpoint` — the Hub auth/account API: `POST /auth/cli/code`,
 *   `POST /auth/cli/verify?code=…` (browser sign-in), `GET /api/v0/me`
 *   (API-token verification). For official origins this is always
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
    method: "GET" | "POST",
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
