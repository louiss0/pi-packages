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
 *    `hub_user_id` for Hub tokens or the legacy `session` slot for CLI
 *    tokens (upstream `run_hub_login`'s `auth_type` check).
 *
 * Credential flows: `browser` (CLI code poll), `token` (`atapi_…` verified
 * against `/api/v0/me`), and `password` (username/password against
 * `POST /api/v0/login` with TOTP re-prompt on `2fa_required`). Hub
 * registration lives in `hub-register.ts`.
 */

import { hostname as osHostname } from "node:os";

import { saveHubSessionToken, saveSessionToken } from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import { accountError } from "./errors";
import { createLegacySyncClient } from "./http";
import {
  createHubClient,
  DEFAULT_HUB_ENDPOINT,
  hubShortCode,
  isHubApiToken,
  type HubClient,
  type HubSessionCredentials,
} from "./hub-http";
import {
  cancelled,
  finalizeLoginSession,
  hostOf,
  planKeyPersist,
  resolveLoginKey,
  resolveLoginTarget,
  runWithLoginTarget,
  type AtuinLoginDeps,
  type FinalizedLoginSession,
  type LoginOptions,
  type PreparedLogin,
  type ResolvedLoginKey,
} from "./login";
import type { RemoteRecordClient } from "./remote-verify";

// ---------------------------------------------------------------------------
// Options / result
// ---------------------------------------------------------------------------

/** Hub credential flows: CLI-code browser, API token, username/password. */
export type HubAuthMethod = "browser" | "token" | "password";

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
        value: "password",
        label: "Username + password",
        description:
          "sign in with your Hub username and password; a two-factor code is requested when your account requires it",
      },
      {
        value: "token",
        label: "API token",
        description: "paste an atapi_… token from the Hub",
      },
    ],
  });
  if (pick === undefined) throw cancelled();
  if (pick === "token" || pick === "password") return pick;
  return "browser";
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

/** Username entry shared by the Hub password sign-in and API register. */
export async function promptAccountUsername(
  deps: AtuinLoginDeps,
): Promise<string> {
  const raw = await deps.prompts.text({ title: "Atuin username" });
  if (raw === undefined) throw cancelled();
  const username = raw.trim();
  if (username === "") {
    throw accountError("account.username-required", "username is required");
  }
  return username;
}

/**
 * Username/password sign-in against `POST /api/v0/login`, mirroring
 * upstream `run_hub_login`'s `--username` branch: a `2fa_required`
 * challenge re-prompts for a TOTP code and retries the login with it.
 */
async function runPasswordSignIn(
  deps: AtuinLoginDeps,
  client: HubClient,
): Promise<HubSessionCredentials> {
  const { prompts } = deps;
  const username = await promptAccountUsername(deps);
  const password = await prompts.secret({
    title: "Atuin password",
    allowEmpty: true,
  });
  if (password === undefined) throw cancelled();

  let totpCode: string | undefined;
  for (;;) {
    const result = await client.loginWithPassword({
      username,
      password,
      ...(totpCode !== undefined ? { totpCode } : {}),
    });
    if (result.status === "success") {
      return {
        session: result.session,
        ...(result.auth !== undefined ? { auth: result.auth } : {}),
        ...(result.userId !== undefined ? { userId: result.userId } : {}),
      };
    }

    // `AuthResponse::TwoFactorRequired`: ask for the code and retry —
    // upstream loops the same way until success or cancellation.
    const code = await prompts.secret({
      title: "Atuin two-factor code",
      helpText: "enter the current code from your authenticator app",
      allowEmpty: false,
    });
    if (code === undefined) throw cancelled();
    totpCode = code.trim();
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

export interface HubBrowserSignInOptions {
  /**
   * Append `signup=1` to the approval URL so the Hub shows its signup page —
   * upstream `login::Cmd::from_registration` (`ensure_hub_session`).
   */
  signup?: boolean;
}

/**
 * Run the browser CLI-code sign-in: request a code, open (or display) the
 * approval URL, then poll until the Hub issues a session. Exported for Hub
 * registration, which reuses the flow with `signup: true`.
 */
export async function runHubBrowserSignIn(
  deps: AtuinLoginDeps,
  client: HubClient,
  options: HubLoginOptions,
  signIn: HubBrowserSignInOptions = {},
): Promise<{ token: string; userId?: string }> {
  const { prompts } = deps;
  const hostname = deps.hostname ?? osHostname;

  const session = await client.requestCliCode(hostname());
  let authUrl = session.authUrl;
  if (signIn.signup === true) {
    const url = new URL(authUrl);
    url.searchParams.set("signup", "1");
    authUrl = url.toString();
  }
  const shortCode = hubShortCode(session.code);
  const opened = deps.openBrowser?.(authUrl) ?? false;

  // The approval URL carries the code — it is the sign-in credential, shown
  // only so the user can open it manually when no browser is available.
  // The short code is the out-of-band check against a look-alike page.
  if (opened) {
    prompts.notify(
      `Opened the Atuin Hub sign-in page in your browser. If it did not open, ` +
        `visit ${authUrl} — confirm the page shows code ${shortCode}`,
      "info",
    );
  } else {
    prompts.notify(
      `Could not open a browser — visit ${authUrl} to sign in with ` +
        `Atuin Hub, and confirm the page shows code ${shortCode}`,
      "warning",
    );
  }

  return pollForHubSession(deps, client, session.code, options);
}

// ---------------------------------------------------------------------------
// Credential acquisition
// ---------------------------------------------------------------------------

/**
 * Session material plus how upstream `run_hub_login` routes it: `"hub"`
 * credentials (`auth_type == "hub"` or an `atapi_` token) save to
 * `hub_session`/`hub_user_id` and verify records with `Bearer`; `"cli"`
 * credentials save to the legacy `session` slot, verify with `Token`, and
 * carry the account-not-migrated notes.
 */
export interface HubSessionCredential {
  token: string;
  userId?: string;
  sessionKind: "hub" | "cli";
}

interface HubCredential extends HubSessionCredential {
  method: HubAuthMethod;
}

/** Upstream `auth_type == "hub" || is_hub_token(session)` routing. */
export function hubSessionKind(
  auth: string | undefined,
  token: string,
): "hub" | "cli" {
  return auth === "hub" || isHubApiToken(token) ? "hub" : "cli";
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
    return { token, method, sessionKind: "hub" };
  }

  if (method === "password") {
    const credentials = await runPasswordSignIn(deps, client);
    return {
      token: credentials.session,
      ...(credentials.userId !== undefined
        ? { userId: credentials.userId }
        : {}),
      method,
      sessionKind: hubSessionKind(credentials.auth, credentials.session),
    };
  }

  const completed = await runHubBrowserSignIn(deps, client, options);
  return {
    token: completed.token,
    ...(completed.userId !== undefined ? { userId: completed.userId } : {}),
    method,
    // `hub::save_session` always writes the Hub slots for the OAuth flow.
    sessionKind: "hub",
  };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/** Upstream `account-not-migrated-note` + `account-not-migrated-hint`. */
const HUB_NOT_MIGRATED_NOTE =
  "Note: Your account has not been fully migrated to Atuin Hub. " +
  "Sync will continue to work, but you can visit hub.atuin.sh to create a " +
  "Hub account and link it to your existing CLI account.";

/**
 * Session-kind routing shared by Hub login and registration, mirroring
 * upstream `run_hub_login`/`register::Cmd::run`: Hub credentials save to
 * `hub_session`/`hub_user_id` and verify the key over Bearer-authenticated
 * record endpoints; CLI-kind credentials save to the legacy `session`
 * slot, verify over `Token`-authenticated record endpoints (the same
 * requests the legacy client makes), and log the not-migrated notes.
 */
export async function finalizeHubCredentialSession(
  deps: AtuinLoginDeps,
  snapshot: AtuinStateSnapshot,
  input: {
    client: HubClient;
    /** Sync address the record endpoints live on (`prepared.effectiveAddress`). */
    syncAddress: string;
    credential: HubSessionCredential;
    resolvedKey: ResolvedLoginKey;
  },
): Promise<FinalizedLoginSession> {
  const { prompts } = deps;
  const { credential } = input;
  const isHubKind = credential.sessionKind === "hub";

  // CLI-kind sessions authenticate record requests with `Token`, exactly
  // like the legacy client — upstream `AuthToken::Token` for `session`.
  const verifyClient: RemoteRecordClient = isHubKind
    ? input.client
    : createLegacySyncClient({
        syncAddress: input.syncAddress,
        fetch: deps.fetch,
        ...(deps.networkTimeoutMs !== undefined
          ? { timeoutMs: deps.networkTimeoutMs }
          : {}),
      });

  return finalizeLoginSession(deps, snapshot, {
    saveAuth: (meta) => {
      if (isHubKind) {
        saveHubSessionToken(meta, credential.token, credential.userId);
      } else {
        saveSessionToken(meta, credential.token);
        prompts.notify(HUB_NOT_MIGRATED_NOTE, "info");
      }
    },
    client: verifyClient,
    sessionToken: credential.token,
    resolvedKey: input.resolvedKey,
  });
}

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

  const finalized = await finalizeHubCredentialSession(deps, snapshot, {
    client,
    syncAddress: prepared.effectiveAddress,
    credential,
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
  return runWithLoginTarget(deps, resolution, (prepared) =>
    runHubSessionFlow(deps, prepared, options),
  );
}
