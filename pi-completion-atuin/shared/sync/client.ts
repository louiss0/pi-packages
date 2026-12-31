/**
 * The sync-server HTTP client — the TypeScript mirror of upstream
 * `crates/atuin-sync/src/api_client.rs` `Client` plus the capability
 * negotiation of `client-caps.rs`/`caps-middleware.rs`/`caps-http.rs`.
 *
 * Covered surface (everything the loose-record sync state machine needs):
 *
 * - `GET  {sync}/api/v0/record` — remote record-status index
 *   (`record_status`; the only endpoint that runs `ensure_version`).
 * - `GET  {sync}/api/v0/record/next?host&tag&start&count` — one page of
 *   records (`RecordsRequest::page`; no version check upstream).
 * - `POST {sync}/api/v0/record` — upload a JSON array of records, splitting
 *   recursively under the 2 MiB body limit (`post_records`).
 * - `GET  {sync}/api/v0/capabilities` — capability document; its `version`
 *   is the opaque token echoed back as `x-atuin-capabilities-known`, and a
 *   differing `x-atuin-capabilities-available` response header triggers a
 *   refresh (`CapClient` + `CapMiddleware` in `Continue` mode).
 *
 * Auth is `Authorization: Bearer <t>` (Hub) or `Authorization: Token <t>`
 * (legacy), mirroring `AuthToken::to_header_value`. `extra_headers` are sent
 * on every request but can never override Atuin's own headers, and — like
 * upstream `client_builder` — their presence refuses cross-origin redirects.
 */

import {
  ATUIN_PROTOCOL_VERSION,
  ATUIN_USER_AGENT,
  appendUrlPath,
} from "../account/http";
import type { RecordSeriesKey, RecordStatusIndex } from "../records/store";
import { syncError, type SyncError } from "./errors";
import { parseJsonExact, type JsonValue } from "./json";
import {
  parseRecordStatusIndex,
  parseSyncRecord,
  recordToJson,
  type SyncRecord,
} from "./wire";

const MIN_SERVER_MAJOR = 18;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Upstream `record_upload_body` limit: 2 MiB of serialized JSON. */
const UPLOAD_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

/** Upstream redirect policy cap (`attempt.previous().len() > 10`). */
const MAX_REDIRECTS = 10;

const KNOWN_CAPS_HEADER = "x-atuin-capabilities-known";
const AVAILABLE_CAPS_HEADER = "x-atuin-capabilities-available";

// ---------------------------------------------------------------------------
// Injectable transport
// ---------------------------------------------------------------------------

export interface SyncFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** Raw response bytes — required for binary bodies (packfile blobs). */
  bytes(): Promise<Uint8Array>;
  /** Final request URL when the transport knows it (error messages). */
  url?: string;
}

export interface SyncFetchInit {
  method: string;
  headers: Record<string, string>;
  /** JSON text for API calls; raw bytes for the presigned blob PUT. */
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** `"manual"` returns 3xx responses to the caller (used for the
   *  extra_headers same-origin redirect policy); `"follow"` delegates. */
  redirect?: "follow" | "manual";
}

export type SyncFetch = (
  url: string,
  init: SyncFetchInit,
) => Promise<SyncFetchResponse>;

/** Upstream `AuthToken`: `Bearer` for Hub sessions, `Token` for legacy. */
export interface SyncAuthToken {
  scheme: "Bearer" | "Token";
  token: string;
}

export interface SyncRecordsEndpoint {
  /** Upstream `RecordsRequest::first_from`. */
  firstFrom(start: number): Promise<SyncRecord | undefined>;
  /** Upstream `RecordsRequest::page`: `count` records at/after `start`. */
  fetchPage(start: number, count: number): Promise<SyncRecord[]>;
}

export interface SyncApiClient {
  /** Upstream `Client::record_status`. */
  recordStatus(): Promise<RecordStatusIndex>;
  /** Upstream `Client::records`. */
  records(series: RecordSeriesKey): SyncRecordsEndpoint;
  /** Upstream `Client::post_records` (recursive 2 MiB split included). */
  postRecords(records: SyncRecord[]): Promise<void>;
  /**
   * Upstream `Client::download_packfile`: resolve the manifest's presigned
   * download URL through the authenticated API, then fetch the blob
   * unauthenticated (S3 rejects presigned requests carrying auth headers).
   */
  downloadPackfile(manifestId: string): Promise<Uint8Array>;
  /**
   * Upstream `Client::upload_packfile`: POST the manifest descriptor for a
   * presigned upload URL, PUT the blob bytes unauthenticated (S3 rejects
   * presigned requests carrying auth), then confirm. `recordIds` are the
   * covered record ids the packed blob contains.
   */
  uploadPackfile(
    manifestId: string,
    recordIds: readonly string[],
    blob: Uint8Array,
  ): Promise<void>;
  /**
   * Upstream `CapClient::get_server` reduced to the raw advertised value:
   * `undefined` when capabilities were never fetched or the name is absent
   * or malformed — callers apply their own defaults.
   */
  getServerCapability(name: string): Promise<JsonValue | undefined>;
}

export interface SyncClientOptions {
  /** Sync server base URL (`settings.sync_address`). */
  syncAddress: string;
  auth: SyncAuthToken;
  fetch?: SyncFetch;
  /** User-configured extra headers (upstream `extra_headers` setting). */
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stripQuery(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

function originKey(url: URL): string {
  const port =
    url.port !== ""
      ? url.port
      : url.protocol === "https:"
        ? "443"
        : url.protocol === "http:"
          ? "80"
          : "";
  return `${url.protocol}//${url.hostname}:${port}`;
}

function isJsonObjectValue(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function remoteRequest(message: string, cause?: unknown): SyncError {
  return syncError("remote-request", message, cause);
}

/** Port of upstream `handle_resp_error`: non-2xx -> error, 503/429 special. */
async function checkedResponse(
  response: SyncFetchResponse,
  requestUrl: string,
): Promise<void> {
  const status = response.status;
  const url = stripQuery(response.url ?? requestUrl);
  if (status === 503) {
    throw remoteRequest(
      "Service unavailable: check https://status.atuin.sh (or get in touch with your host)",
    );
  }
  if (status === 429) {
    throw remoteRequest("Rate limited; please wait before doing that again");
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
      throw remoteRequest(
        status < 500
          ? `Invalid request to the service at ${url}, ${status} - ${reason}.`
          : `There was an error with the atuin sync service at ${url}, server error ${status}: ${reason}.\nIf the problem persists, contact the host`,
      );
    }
    throw remoteRequest(
      `There was an error with the atuin sync service at ${url}, Status ${status}.\n` +
        `Response body: ${body}\nIf the problem persists, contact the host`,
    );
  }
}

/** Port of upstream `ensure_version` for the record-status endpoint. */
function ensureSyncVersion(
  headers: { get(name: string): string | null },
  url: string,
  mismatchMessage: string,
): void {
  const raw = headers.get("atuin-version");
  if (raw === null) {
    throw remoteRequest(
      `${stripQuery(url)} did not respond like an Atuin sync server: its response has no ` +
        `atuin-version header. Check that \`sync_address\` points at your sync server; ` +
        `if it does, the server is too old or unhealthy`,
    );
  }
  const major = Number.parseInt(raw, 10);
  if (!Number.isFinite(major)) {
    throw remoteRequest(`failed to parse server version: ${raw}`);
  }
  if (major < MIN_SERVER_MAJOR) {
    throw remoteRequest(mismatchMessage);
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createSyncClient(options: SyncClientOptions): SyncApiClient {
  const {
    syncAddress,
    auth,
    extraHeaders = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;
  const fetchImpl: SyncFetch =
    options.fetch ??
    (async (url, init) => {
      const response = await fetch(url, {
        method: init.method,
        headers: init.headers,
        // `new Uint8Array(u8)` re-types the copy as `Uint8Array<ArrayBuffer>`,
        // which DOM `BodyInit` accepts (`ArrayBufferView<ArrayBuffer>`).
        ...(init.body !== undefined
          ? {
              body:
                typeof init.body === "string"
                  ? init.body
                  : new Uint8Array(init.body),
            }
          : {}),
        ...(init.signal !== undefined ? { signal: init.signal } : {}),
        ...(init.redirect !== undefined ? { redirect: init.redirect } : {}),
      });
      return {
        status: response.status,
        headers: response.headers,
        text: () => response.text(),
        bytes: async () => new Uint8Array(await response.arrayBuffer()),
        url: response.url,
      };
    });

  const hasExtraHeaders = Object.keys(extraHeaders).length > 0;
  const authHeader = `${auth.scheme} ${auth.token}`;
  const capabilitiesUrl = appendUrlPath(syncAddress, "api/v0/capabilities");

  // --- Capability state (upstream `CapClient`) -----------------------------
  // `capsToken` is the server's opaque version string; `capsMap` the parsed
  // `capabilities` object. Both stay undefined until the first fetch settles
  // (successfully or not) — a failed fetch only means defaults apply.
  let capsToken: string | undefined;
  let capsMap: Record<string, JsonValue> | undefined;
  let capsChain: Promise<void> = Promise.resolve();

  /** Upstream `fetch_server_caps`: plain GET, auth yes, caps headers no. */
  async function fetchCapabilities(): Promise<void> {
    const response = await transport("GET", capabilitiesUrl, {
      headers: {
        ...extraHeaders,
        authorization: authHeader,
        "user-agent": ATUIN_USER_AGENT,
        "atuin-version": ATUIN_PROTOCOL_VERSION,
      },
    });
    if (response.status < 200 || response.status >= 300) {
      throw remoteRequest(
        `capabilities request to ${stripQuery(capabilitiesUrl)} failed with status ${response.status}`,
      );
    }
    let body: JsonValue;
    try {
      body = parseJsonExact(await response.text());
    } catch (error) {
      throw remoteRequest("capabilities response is not valid JSON", error);
    }
    if (
      !isJsonObjectValue(body) ||
      typeof body["version"] !== "string" ||
      !isJsonObjectValue(body["capabilities"])
    ) {
      throw remoteRequest("capabilities response has an unexpected shape");
    }
    capsToken = body["version"];
    capsMap = body["capabilities"];
  }

  // Eager warm-up like upstream `CapClient::new_with_auth`; failures are
  // non-fatal and simply leave capabilities unknown.
  capsChain = fetchCapabilities().catch(() => undefined);

  /** Upstream `refresh_if_stale`: fetch only when our token differs. */
  function scheduleCapsRefresh(available: string): Promise<void> {
    const next = capsChain.then(async () => {
      if (capsToken === available) return;
      try {
        await fetchCapabilities();
      } catch {
        // Best-effort: a refresh failure must not fail a served request.
      }
    });
    capsChain = next;
    return next;
  }

  // --- Transport ------------------------------------------------------------

  /**
   * One request through the redirect policy. With `extra_headers` configured
   * upstream installs a custom policy that refuses cross-origin redirects
   * (they would leak the headers) and caps the chain; without them reqwest's
   * default follow applies, which we delegate to the fetch implementation.
   */
  async function transport(
    method: string,
    url: string,
    init: { headers: Record<string, string>; body?: string | Uint8Array },
  ): Promise<SyncFetchResponse> {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = url;
    let currentMethod = method;
    let currentBody = init.body;

    for (let redirects = 0; ; redirects++) {
      const response = await fetchImpl(current, {
        method: currentMethod,
        headers: init.headers,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        signal,
        redirect: hasExtraHeaders ? "manual" : "follow",
      });
      if (!hasExtraHeaders || !isRedirectStatus(response.status)) {
        response.url ??= current;
        return response;
      }
      const location = response.headers.get("location");
      if (location === null) {
        response.url ??= current;
        return response;
      }
      if (redirects >= MAX_REDIRECTS) {
        throw remoteRequest(
          `too many redirects while requesting ${stripQuery(current)}`,
        );
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        response.url ??= current;
        return response;
      }
      if (originKey(new URL(current)) !== originKey(next)) {
        throw remoteRequest(
          "refusing to follow cross-origin redirect: extra_headers are configured and will " +
            "not be sent to a different origin",
        );
      }
      // reqwest turns POST into GET (dropping the body) on 301/302/303.
      if (
        (response.status === 301 ||
          response.status === 302 ||
          response.status === 303) &&
        currentMethod === "POST"
      ) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      current = next.toString();
    }
  }

  /**
   * An authenticated API request: stamps the known capabilities token, awaits
   * the capabilities chain so the freshest token is sent, then applies the
   * `CapMismatch::Continue` rule — an `x-atuin-capabilities-available`
   * response header differing from ours schedules a refresh.
   */
  async function send(
    method: string,
    url: string,
    init: { headers?: Record<string, string>; body?: string | Uint8Array } = {},
  ): Promise<SyncFetchResponse> {
    await capsChain;
    const headers: Record<string, string> = {
      ...extraHeaders,
      authorization: authHeader,
      "user-agent": ATUIN_USER_AGENT,
      "atuin-version": ATUIN_PROTOCOL_VERSION,
      ...init.headers,
    };
    if (capsToken !== undefined) {
      headers[KNOWN_CAPS_HEADER] = capsToken;
    }
    const response = await transport(method, url, {
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const available = response.headers.get(AVAILABLE_CAPS_HEADER);
    if (available !== null && available !== capsToken) {
      await scheduleCapsRefresh(available);
    }
    return response;
  }

  async function parseBody(
    response: SyncFetchResponse,
    what: string,
  ): Promise<JsonValue> {
    try {
      return parseJsonExact(await response.text());
    } catch (error) {
      throw remoteRequest(`${what} response is not valid JSON`, error);
    }
  }

  function parseRecordPage(body: JsonValue): SyncRecord[] {
    if (!Array.isArray(body)) {
      throw remoteRequest("record page response is not a JSON array");
    }
    return body.map((entry) => {
      try {
        return parseSyncRecord(entry);
      } catch (error) {
        throw remoteRequest("record page contains an invalid record", error);
      }
    });
  }

  // --- Upstream `record_upload_body` ----------------------------------------

  function recordUploadBody(records: SyncRecord[]): string | null {
    if (records.length > 1) {
      let rawBytes = 0;
      for (const record of records) {
        rawBytes += Buffer.byteLength(record.data.raw, "utf8");
        if (rawBytes > UPLOAD_BODY_LIMIT_BYTES) return null;
      }
    }
    const body = `[${records.map(recordToJson).join(",")}]`;
    return records.length <= 1 ||
      Buffer.byteLength(body, "utf8") <= UPLOAD_BODY_LIMIT_BYTES
      ? body
      : null;
  }

  async function postRecords(records: SyncRecord[]): Promise<void> {
    const body = recordUploadBody(records);
    if (body !== null) {
      const url = appendUrlPath(syncAddress, "api/v0/record");
      const response = await send("POST", url, {
        headers: { "content-type": "application/json" },
        body,
      });
      // A proxy or another server can enforce a smaller limit.
      if (response.status !== 413 || records.length <= 1) {
        await checkedResponse(response, url);
        return;
      }
    }
    // Upload the lower indices first so an interruption leaves a contiguous
    // prefix (upstream `split_at(len / 2)` recursion).
    const mid = Math.floor(records.length / 2);
    await postRecords(records.slice(0, mid));
    await postRecords(records.slice(mid));
  }

  // --- Public surface --------------------------------------------------------

  return {
    async recordStatus() {
      const url = appendUrlPath(syncAddress, "api/v0/record");
      const response = await send("GET", url);
      await checkedResponse(response, url);
      ensureSyncVersion(
        response.headers,
        response.url ?? url,
        "could not sync records due to version mismatch",
      );
      const body = await parseBody(response, "record status");
      try {
        return parseRecordStatusIndex(body);
      } catch (error) {
        throw remoteRequest(
          "record status response has an unexpected shape",
          error,
        );
      }
    },

    records(series) {
      const fetchPage = async (
        start: number,
        count: number,
      ): Promise<SyncRecord[]> => {
        const url = new URL(appendUrlPath(syncAddress, "api/v0/record/next"));
        url.searchParams.set("host", series.hostId);
        url.searchParams.set("tag", series.tag);
        url.searchParams.set("start", String(start));
        url.searchParams.set("count", String(count));
        const href = url.toString();
        const response = await send("GET", href);
        await checkedResponse(response, href);
        // Upstream `page()` performs no `ensure_version` check.
        return parseRecordPage(await parseBody(response, "record page"));
      };
      return {
        firstFrom: async (start) => (await fetchPage(start, 1))[0],
        fetchPage,
      };
    },

    postRecords,

    /**
     * Upstream `Client::download_packfile` + `get_packfile_download_url`:
     * `GET api/v0/packfiles/{id}` on the authenticated client yields
     * `{download_url}`; the blob itself comes from `lfs_client` — a bare
     * client with no auth, no extra headers, and default redirect
     * following (presigned URLs may redirect to a CDN).
     */
    async downloadPackfile(manifestId) {
      const url = appendUrlPath(syncAddress, `api/v0/packfiles/${manifestId}`);
      const response = await send("GET", url);
      await checkedResponse(response, url);
      const body = await parseBody(response, "packfile download");

      // `PackfileDownloadResponse { download_url }` — serde `Url` requires
      // an absolute URL, so a non-string or unparseable value fails here.
      const downloadUrl =
        isJsonObjectValue(body) && typeof body["download_url"] === "string"
          ? body["download_url"]
          : undefined;
      if (downloadUrl === undefined) {
        throw remoteRequest(
          "packfile download response has an unexpected shape",
        );
      }
      try {
        new URL(downloadUrl);
      } catch (error) {
        throw remoteRequest("packfile download_url is not a valid URL", error);
      }

      const signal = AbortSignal.timeout(timeoutMs);
      const blob = await fetchImpl(downloadUrl, {
        method: "GET",
        headers: {},
        signal,
        redirect: "follow",
      });
      blob.url ??= downloadUrl;
      await checkedResponse(blob, downloadUrl);
      return blob.bytes();
    },

    /**
     * Upstream `Client::upload_packfile` + `put_packfile` +
     * `confirm_packfile`: `POST api/v0/packfiles` with the serde_json
     * descriptor `{manifest_id, records, packfile_size_bytes}` yields
     * `{upload_url}`; the blob goes to that presigned URL through a bare
     * client — no auth, no extra headers, default redirect following —
     * then `POST api/v0/packfiles/{id}/confirm` (idempotent server-side).
     * Upstream fans a page's packfiles out 16-wide; the hook calls this
     * once per manifest.
     */
    async uploadPackfile(manifestId, recordIds, blob) {
      const url = appendUrlPath(syncAddress, "api/v0/packfiles");
      const body = JSON.stringify({
        manifest_id: manifestId,
        records: recordIds,
        packfile_size_bytes: blob.length,
      });
      const response = await send("POST", url, {
        headers: { "content-type": "application/json" },
        body,
      });
      await checkedResponse(response, url);
      const parsed = await parseBody(response, "packfile upload");

      // `PackfileResponse { upload_url }` — serde `Url` requires an
      // absolute URL, so a non-string or unparseable value fails here.
      const uploadUrl =
        isJsonObjectValue(parsed) && typeof parsed["upload_url"] === "string"
          ? parsed["upload_url"]
          : undefined;
      if (uploadUrl === undefined) {
        throw remoteRequest("packfile upload response has an unexpected shape");
      }
      try {
        new URL(uploadUrl);
      } catch (error) {
        throw remoteRequest("packfile upload_url is not a valid URL", error);
      }

      // `put_packfile`: `lfs_client` — unauthenticated by design; S3 rejects
      // presigned requests that also carry an Authorization header.
      const signal = AbortSignal.timeout(timeoutMs);
      const put = await fetchImpl(uploadUrl, {
        method: "PUT",
        headers: {},
        body: blob,
        signal,
        redirect: "follow",
      });
      put.url ??= uploadUrl;
      await checkedResponse(put, uploadUrl);

      // `confirm_packfile`: idempotent — the server no-ops a repeat.
      const confirmUrl = appendUrlPath(
        syncAddress,
        `api/v0/packfiles/${manifestId}/confirm`,
      );
      const confirm = await send("POST", confirmUrl);
      await checkedResponse(confirm, confirmUrl);
    },

    async getServerCapability(name) {
      await capsChain;
      return capsMap?.[name];
    },
  };
}
