/**
 * Password change for `/atuin:password`, mirroring upstream
 * `crates/atuin/src/command/client/account/change_password.rs` and the
 * `AuthClient::change_password` implementations (`LegacyAuthClient` /
 * `HubAuthClient`) at the pinned 18.30.x boundary.
 *
 * Flow:
 * 1. Fail closed when a verified enabled daemon is running — a password
 *    mutation is an account-state change and daemon IPC is a later ticket.
 * 2. Require stored session material for the *effective* protocol: the
 *    legacy `session` slot for `legacy`, the Hub `hub_session` slot for
 *    `hub`. Either slot alone never satisfies the other protocol.
 * 3. Prompt for the current password, the new password, and a repeat of
 *    the new password — all before any network call, so a mismatch or
 *    cancellation leaves no partial state (upstream `NewPassword::Change`).
 * 4. Dispatch on the effective protocol:
 *    - legacy: `PATCH {sync_address}/account/password` with
 *      `Authorization: Token <session>` and no `totp_code` — legacy
 *      servers have no 2FA, so there is no challenge loop.
 *    - hub: `PATCH {hub_endpoint}/api/v0/account/password` with
 *      `Authorization: Bearer <hub_session>`; a `2fa_required` challenge
 *      re-prompts for a TOTP code and retries (upstream loops the same
 *      way), `invalid_2fa_code` and other rejections fail immediately.
 *
 * Secret handling: passwords and TOTP codes only ever flow into request
 * bodies — they are never logged, notified, or included in errors or the
 * result. Remote account deletion remains out of scope (upstream has no
 * such command either).
 */

import {
  META_KEY_HUB_SESSION,
  META_KEY_SESSION,
  openMetaStore,
  type MetaDb,
} from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import { AtuinAccountError, accountError } from "./errors";
import { createLegacySyncClient } from "./http";
import { createHubClient, isHubApiToken } from "./hub-http";
import { resolveHubEndpoint } from "./hub-login";
import { hostOf, normalizeSyncAddress, type AtuinLoginDeps } from "./login";

// ---------------------------------------------------------------------------
// Result / prompts
// ---------------------------------------------------------------------------

export interface PasswordChangeResult {
  /** Display host of the sync server the account belongs to. */
  server: string;
  protocol: "legacy" | "hub";
}

function cancelled(): AtuinAccountError {
  return accountError("account.cancelled", "password change cancelled");
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/**
 * Fail closed when a verified enabled daemon is running; warn when it is
 * enabled but stopped. Mirrors the login/logout daemon boundary — the
 * password change is a remote account mutation, not daemon-coordinated
 * state, so a stopped daemon needs no special handling beyond the notice.
 */
function daemonGuard(deps: AtuinLoginDeps, snapshot: AtuinStateSnapshot): void {
  const daemon = snapshot.daemon;
  if (daemon.enabled && daemon.state !== "not-running") {
    throw accountError(
      "account.daemon-active",
      daemon.state === "running"
        ? "the Atuin daemon is enabled and appears to be running; password changes must go through the atuin CLI while it runs (daemon control arrives in a later release)"
        : "the Atuin daemon is enabled but its state could not be verified; refusing to change account state directly",
    );
  }
  if (daemon.enabled) {
    deps.prompts.notify(
      "Atuin daemon is enabled but not running; the password change applies on the server and needs no daemon coordination",
      "info",
    );
  }
}

interface SessionTokens {
  session?: string | undefined;
  hubSession?: string | undefined;
}

/**
 * Read the auth slots from `meta.db` when the store exists. A missing
 * meta.db yields empty tokens — and is never created by this read-only
 * flow. Schema-incompatible stores fail closed via `account.meta`.
 */
function readSessionTokens(
  deps: AtuinLoginDeps,
  metaDbPath: string,
): SessionTokens {
  if (!deps.exists(metaDbPath)) return {};
  let meta: MetaDb;
  try {
    meta = openMetaStore(metaDbPath, {
      exists: deps.exists,
      mkdir: deps.makeDir,
      openDatabase: deps.openDatabase,
    });
  } catch (error) {
    throw accountError(
      "account.meta",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  try {
    return {
      session: meta.get(META_KEY_SESSION),
      hubSession: meta.get(META_KEY_HUB_SESSION),
    };
  } finally {
    meta.close();
  }
}

/**
 * The configured `sync_address` normalized to an absolute http(s) URL.
 * Fails closed on an invalid or non-http(s) value — upstream would hand
 * the raw string to the HTTP client, but a mistyped address must never
 * silently redirect credentials.
 */
function resolveEffectiveAddress(snapshot: AtuinStateSnapshot): string {
  const raw = snapshot.config.syncAddress;
  const normalized = snapshot.config.syncAddressValid
    ? normalizeSyncAddress(raw)
    : undefined;
  if (normalized === undefined) {
    throw accountError(
      "account.config",
      `configured sync_address "${raw}" is not a valid URL`,
    );
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/**
 * Current password → new password → repeated new password. Each entry is
 * validated as it arrives (mirroring `promptRegisterCredentials`); all
 * prompts run before any network call.
 */
async function promptNewPassword(
  deps: AtuinLoginDeps,
): Promise<{ currentPassword: string; newPassword: string }> {
  const { prompts } = deps;

  const current = await prompts.secret({
    title: "Current Atuin password",
    allowEmpty: true,
  });
  if (current === undefined) throw cancelled();
  if (current.trim() === "") {
    throw accountError(
      "account.password-required",
      "current password is required",
    );
  }

  const next = await prompts.secret({
    title: "New Atuin password",
    allowEmpty: true,
  });
  if (next === undefined) throw cancelled();
  if (next.trim() === "") {
    throw accountError("account.password-required", "new password is required");
  }

  const repeat = await prompts.secret({
    title: "Repeat new password",
    allowEmpty: true,
  });
  if (repeat === undefined) throw cancelled();
  if (repeat !== next) {
    throw accountError(
      "account.password-mismatch",
      "the new passwords did not match — password change cancelled",
    );
  }

  return { currentPassword: current, newPassword: next };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Run the password change end to end. Throws `AtuinAccountError` on any
 * failure or cancellation; returns a secret-free result on success.
 */
export async function runPasswordChange(
  deps: AtuinLoginDeps,
): Promise<PasswordChangeResult> {
  const snapshot = deps.inspectState();
  daemonGuard(deps, snapshot);

  const cfg = snapshot.config;

  // -- Session material -----------------------------------------------------
  const tokens = readSessionTokens(deps, cfg.metaDbPath);
  if (tokens.session === undefined && tokens.hubSession === undefined) {
    throw accountError(
      "account.not-logged-in",
      "not logged in — run /atuin:login or /atuin:register first",
    );
  }

  const protocol = cfg.protocol;
  if (protocol === "unknown") {
    throw accountError(
      "account.config",
      'effective sync protocol is "unknown"; cannot determine how to ' +
        "change the password — check sync_protocol in config.toml",
    );
  }

  // Each protocol reads only its own slot: a Hub protocol with just a
  // legacy `session` (or vice versa) has no usable credential — upstream's
  // per-protocol auth client reports the same not-logged-in outcome.
  const authToken = protocol === "legacy" ? tokens.session : tokens.hubSession;
  if (authToken === undefined) {
    throw accountError(
      "account.not-logged-in",
      protocol === "legacy"
        ? "no legacy session is stored — run /atuin:login first"
        : "no Atuin Hub session is stored — run /atuin:login first",
    );
  }
  if (protocol === "hub" && !isHubApiToken(authToken)) {
    // Upstream `HubAuthClient::change_password` rejects non-`atapi_`
    // tokens before sending anything; failing here avoids prompting for
    // passwords that can never be used.
    throw accountError(
      "account.auth-failed",
      "the stored Hub session is not an API token — run /atuin:login to re-authenticate",
    );
  }

  const effectiveAddress = resolveEffectiveAddress(snapshot);
  const credentials = await promptNewPassword(deps);

  // -- Dispatch ---------------------------------------------------------------
  if (protocol === "legacy") {
    const client = createLegacySyncClient({
      syncAddress: effectiveAddress,
      fetch: deps.fetch,
      ...(deps.networkTimeoutMs !== undefined
        ? { timeoutMs: deps.networkTimeoutMs }
        : {}),
    });
    await client.changePassword(authToken, credentials);
    return { server: hostOf(effectiveAddress), protocol: "legacy" };
  }

  const client = createHubClient({
    hubEndpoint: resolveHubEndpoint(snapshot, effectiveAddress),
    syncAddress: effectiveAddress,
    fetch: deps.fetch,
    ...(deps.networkTimeoutMs !== undefined
      ? { timeoutMs: deps.networkTimeoutMs }
      : {}),
    ...(deps.cancelSignal !== undefined
      ? { cancelSignal: deps.cancelSignal }
      : {}),
  });

  // Upstream loops on `MutateResponse::TwoFactorRequired`: prompt for the
  // TOTP code and retry with it until success, a hard failure, or
  // cancellation.
  let totpCode: string | undefined;
  for (;;) {
    const reply = await client.changePassword(authToken, {
      currentPassword: credentials.currentPassword,
      newPassword: credentials.newPassword,
      ...(totpCode !== undefined ? { totpCode } : {}),
    });
    if (reply.status === "success") break;

    const code = await deps.prompts.secret({
      title: "Atuin two-factor code",
      helpText: "enter the current code from your authenticator app",
      allowEmpty: false,
    });
    if (code === undefined) throw cancelled();
    totpCode = code.trim();
  }

  return { server: hostOf(effectiveAddress), protocol: "hub" };
}
