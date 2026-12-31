/**
 * Hub login orchestration for `/atuin:login`, mirroring upstream
 * `crates/atuin/src/command/client/account/login.rs` (`run_hub_login` +
 * `ensure_hub_session`) and `crates/atuin-client/src/hub.rs` at the pinned
 * 18.30.x boundary.
 *
 * Flow (shares the legacy login's prepare/finalize phases):
 * 1. `resolveLoginTarget` — daemon fail-closed guard, server selection, and
 *    the explicit legacy-vs-Hub protocol choice (wizard prompt for
 *    self-hosted servers, `hub`/`legacy` keyword, or config/env pins).
 * 2. `applyLoginTarget` — targeted `config.toml` rewrite of
 *    `sync_address`/`sync_protocol` only.
 * 3. Credential acquisition, one of:
 *    - `ATUIN_API_TOKEN` or a prompted `atapi_…` token, verified against
 *      `GET /api/v0/me` (`hub::verify_token`) before anything is stored;
 *    - the browser CLI flow: `POST /auth/cli/code`, open the approval URL
 *      when a visible browser exists (otherwise display it), show the
 *      short verification code, then poll `POST /auth/cli/verify` every
 *      two seconds for up to ten minutes. Cancellation stores nothing —
 *      the code request writes no state and the poll only reads.
 * 4. `finalizeLoginSession` — the same key resolution, remote key
 *    verification (Bearer-authenticated record index), wrong-key retry,
 *    and key persistence as legacy login, saving `hub_session` +
 *    `hub_user_id` instead of `session`.
 *
 * Username/password/TOTP Hub sign-in and registration arrive with later
 * tickets; `HubAuthMethod` is the seam they extend.
 */

import { hostname as osHostname } from "node:os";

import { saveHubSessionToken } from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import { accountError } from "./errors";
import {
  createHubClient,
  DEFAULT_HUB_ENDPOINT,
  hubShortCode,
  type HubClient,
} from "./hub-http";
import {
  applyLoginTarget,
  cancelled,
  finalizeLoginSession,
  hostOf,
  planKeyPersist,
  resolveLoginKey,
  resolveLoginTarget,
  type AtuinLoginDeps,
  type LoginOptions,
  type PreparedLogin,
} from "./login";

// ---------------------------------------------------------------------------
// Options / result
// ---------------------------------------------------------------------------

/** Hub credential flows implemented by this ticket. */
export type HubAuthMethod = "browser" | "token";

export interface HubLoginOptions extends LoginOptions {
  /**
   * Credential flow override. `ATUIN_API_TOKEN` still wins when set (it acts
   * like upstream's `--token`); otherwise the wizard asks when unset.
   */
  authMethod?: HubAuthMethod;
  /** Poll interval for the browser flow; upstream default is 2s. */
  pollIntervalMs?: number;
  /** Overall browser-flow deadline; upstream default is 10 minutes. */
  authTimeoutMs?: number;
}

export interface HubLoginResult {
  /** Effective sync address the session was created against. */
  address: string;
  /** Display host for notifications. */
  server: string;
  protocol: "hub";
  authMethod: HubAuthMethod;
  /** How the encryption key was obtained. */
  key: "existing" | "generated" | "provided" | "env";
  /** `remote` = verified against the record index; `unreachable` = finalized
   *  anyway after a transient verification failure (upstream behavior). */
  keyVerified: "remote" | "unreachable";
  configChanged: boolean;
}

// ---------------------------------------------------------------------------
// Constants (upstream `hub.rs` defaults)
// ---------------------------------------------------------------------------

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_AUTH_TIMEOUT_MS = 600_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * `Settings::hub_endpoint`: a self-hosted Hub is its own `sync_address`;
 * official origins always authenticate against `hub.atuin.sh`.
 */
export function resolveHubEndpoint(
  snapshot: AtuinStateSnapshot,
  effectiveAddress: string,
): string {
  const cfg = snapshot.config;
  if (cfg.protocol === "hub" && !cfg.officialServer) {
    return effectiveAddress;
  }
  return DEFAULT_HUB_ENDPOINT;
}

function envApiToken(deps: AtuinLoginDeps): string | undefined {
  const value = deps.env["ATUIN_API_TOKEN"];
  return value !== undefined && value !== "" ? value : undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Credential prompts
// ---------------------------------------------------------------------------

async function promptAuthMethod(deps: AtuinLoginDeps): Promise<HubAuthMethod> {
  const pick = await deps.prompts.select({
    title: "Atuin Hub sign-in method",
    options: [
      {
        value: "browser",
        label: "Browser sign-in",
        description:
          "approve the sign-in in your browser; a short code confirms it's you",
      },
      {
        value: "token",
        label: "API token",
        description: "paste an atapi_… token from the Hub",
      },
    ],
  });
  if (pick === undefined) throw cancelled();
  return pick === "token" ? "token" : "browser";
}

/**
 * Masked API-token entry. A non-`atapi_` value reprompts (like the key
 * prompt's decode loop); cancellation returns `undefined` → `cancelled()`.
 */
async function promptApiToken(deps: AtuinLoginDeps): Promise<string> {
  const { prompts } = deps;
  for (;;) {
    const raw = await prompts.secret({
      title: "Atuin Hub API token",
      helpText: 'Paste a Hub API token — it starts with "atapi_"',
      allowEmpty: false,
    });
    if (raw === undefined) throw cancelled();
    const token = raw.trim();
    if (token !== "" && token.startsWith("atapi_")) {
      return token;
    }
    prompts.notify(
      'that is not an Atuin Hub API token — tokens start with "atapi_"',
      "warning",
    );
  }
}

// ---------------------------------------------------------------------------
// Browser sign-in
// ---------------------------------------------------------------------------

/**
 * Poll `verifyCliCode` every `pollIntervalMs` until the Hub reports a token,
 * an error, the deadline, or cancellation. Mirrors upstream
 * `HubAuthSession::wait_for_completion` (2s interval, 10min timeout,
 * tolerant pending) minus the spinner.
 */
async function pollForHubSession(
  deps: AtuinLoginDeps,
  client: HubClient,
  code: string,
  options: HubLoginOptions,
): Promise<{ token: string; userId?: string }> {
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const cancel = deps.cancelSignal;
  const deadline = now() + timeoutMs;

  for (;;) {
    if (cancel?.aborted === true) throw cancelled();
    if (now() >= deadline) {
      throw accountError(
        "account.auth-timeout",
        `Atuin Hub sign-in timed out after ${Math.round(
          timeoutMs / 60_000,
        )} minutes — run /atuin:login to try again`,
      );
    }

    const poll = await client.verifyCliCode(code);
    if (poll.status === "complete") {
      return {
        token: poll.token,
        ...(poll.userId !== undefined ? { userId: poll.userId } : {}),
      };
    }
    if (poll.status === "failed") {
      throw accountError(
        "account.auth-failed",
        `Atuin Hub sign-in failed: ${poll.error}`,
      );
    }

    const remaining = deadline - now();
    await sleep(Math.min(intervalMs, Math.max(0, remaining)));
  }
}

async function runBrowserSignIn(
  deps: AtuinLoginDeps,
  client: HubClient,
  options: HubLoginOptions,
): Promise<{ token: string; userId?: string }> {
  const { prompts } = deps;
  const hostname = deps.hostname ?? osHostname;

  const session = await client.requestCliCode(hostname());
  const shortCode = hubShortCode(session.code);
  const opened = deps.openBrowser?.(session.authUrl) ?? false;

  // The approval URL carries the code — it is the sign-in credential, shown
  // only so the user can open it manually when no browser is available.
  // The short code is the out-of-band check against a look-alike page.
  if (opened) {
    prompts.notify(
      `Opened the Atuin Hub sign-in page in your browser. If it did not open, ` +
        `visit ${session.authUrl} — confirm the page shows code ${shortCode}`,
      "info",
    );
  } else {
    prompts.notify(
      `Could not open a browser — visit ${session.authUrl} to sign in with ` +
        `Atuin Hub, and confirm the page shows code ${shortCode}`,
      "warning",
    );
  }

  return pollForHubSession(deps, client, session.code, options);
}

// ---------------------------------------------------------------------------
// Credential acquisition
// ---------------------------------------------------------------------------

interface HubCredential {
  token: string;
  userId?: string;
  method: HubAuthMethod;
}

async function obtainHubCredential(
  deps: AtuinLoginDeps,
  client: HubClient,
  options: HubLoginOptions,
): Promise<HubCredential> {
  const envToken = envApiToken(deps);

  let method: HubAuthMethod;
  if (envToken !== undefined) {
    // `ATUIN_API_TOKEN` acts like upstream's `--token`: it selects the token
    // flow without asking, and wins over `authMethod`.
    method = "token";
  } else if (options.authMethod !== undefined) {
    method = options.authMethod;
  } else {
    method = await promptAuthMethod(deps);
  }

  if (method === "token") {
    const token = envToken ?? (await promptApiToken(deps));
    // Verify before anything is stored: a rejected token must not leave
    // partial auth state behind.
    await client.verifyApiToken(token);
    return { token, method };
  }

  const completed = await runBrowserSignIn(deps, client, options);
  return {
    token: completed.token,
    ...(completed.userId !== undefined ? { userId: completed.userId } : {}),
    method,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Run the Hub session flow for an already-prepared target. Exported for the
 * protocol dispatcher; `runHubLogin` wraps it with the Hub-only assertion.
 */
export async function runHubSessionFlow(
  deps: AtuinLoginDeps,
  prepared: PreparedLogin,
  options: HubLoginOptions = {},
): Promise<HubLoginResult> {
  const { prompts } = deps;
  const snapshot = prepared.snapshot;

  if (prepared.protocol !== "hub") {
    throw accountError(
      "account.protocol-mismatch",
      `effective sync protocol is "${prepared.protocol}"; expected hub — ` +
        "use the legacy login flow for this server",
    );
  }

  // -- Auth guard ----------------------------------------------------------
  if (snapshot.auth.state === "hub") {
    throw accountError(
      "account.already-logged-in",
      "already logged in to this Atuin Hub; remove the hub session from " +
        "meta.db or use the Atuin CLI to log out first",
    );
  }
  if (snapshot.auth.state === "hub-cli") {
    // Upstream treats HubViaCli as an upgrade path, not a conflict.
    prompts.notify(
      "an existing CLI session was found — Hub sign-in takes precedence for sync",
      "info",
    );
  }

  const client = createHubClient({
    hubEndpoint: resolveHubEndpoint(snapshot, prepared.effectiveAddress),
    syncAddress: prepared.effectiveAddress,
    fetch: deps.fetch,
    ...(deps.networkTimeoutMs !== undefined
      ? { timeoutMs: deps.networkTimeoutMs }
      : {}),
    ...(deps.cancelSignal !== undefined
      ? { cancelSignal: deps.cancelSignal }
      : {}),
  });

  // -- Key resolution ------------------------------------------------------
  // Same order as the legacy flow (and upstream's browser path): resolve the
  // key candidate before the credential exchange — the browser poll can take
  // minutes, so asking for the key first avoids a stale prompt afterwards.
  const resolvedKey = await resolveLoginKey(deps, snapshot);

  // Early persist-plan check: fail before persisting anything obvious when
  // the resolved key cannot be stored safely.
  const earlyPlan = planKeyPersist(deps, {
    keyPath: snapshot.config.keyPath,
    key: resolvedKey.key,
    recordStorePath: snapshot.config.recordStorePath,
  });
  if (earlyPlan.action === "error") {
    throw accountError(earlyPlan.code, earlyPlan.message);
  }

  const credential = await obtainHubCredential(deps, client, options);

  const finalized = await finalizeLoginSession(deps, snapshot, {
    saveAuth: (meta) =>
      saveHubSessionToken(meta, credential.token, credential.userId),
    client,
    sessionToken: credential.token,
    resolvedKey,
  });

  return {
    address: prepared.effectiveAddress,
    server: hostOf(prepared.effectiveAddress),
    protocol: "hub",
    authMethod: credential.method,
    key: finalized.kind,
    keyVerified:
      finalized.verified === "unreachable" ? "unreachable" : "remote",
    configChanged: prepared.configChanged,
  };
}

/**
 * Run the Hub login flow end to end. Throws `AtuinAccountError` on any
 * failure or cancellation; returns a secret-free result on success.
 *
 * Hub-only: a target that resolves to the legacy protocol is rejected before
 * any config write — the protocol dispatcher (`runLogin`) routes legacy
 * targets to the legacy flow instead.
 */
export async function runHubLogin(
  deps: AtuinLoginDeps,
  options: HubLoginOptions = {},
): Promise<HubLoginResult> {
  const resolution = await resolveLoginTarget(deps, options);
  if (resolution.target.protocol !== "hub") {
    throw accountError(
      "account.protocol-mismatch",
      "the selected server resolves to the legacy protocol — use the legacy " +
        "login flow (/atuin:login) for this server",
    );
  }
  const prepared = await applyLoginTarget(deps, resolution);
  return runHubSessionFlow(deps, prepared, options);
}
