/**
 * Registration for `/atuin:register`, mirroring upstream
 * `crates/atuin/src/command/client/account/register.rs` (`run`) at the
 * pinned 18.30.x boundary.
 *
 * Two protocol branches share this file's legacy half:
 *
 * - Legacy (`runLegacyRegister` / `runLegacyRegisterSession`): username,
 *   email, and password-twice prompts, `GET /user/{username}` probe +
 *   `POST /register` via the shared client, then `runSessionKeyFlow` — the
 *   exact same key resolution, remote verification, wrong-key retry,
 *   persistence, and rollback path as `/atuin:login`.
 * - Hub (`hub-register.ts` + `register-dispatch.ts`): the browser signup
 *   flow (upstream delegates to `login::Cmd` with `from_registration`) or
 *   direct `POST /api/v0/register`, routed by `runRegister`.
 *
 * `runLegacyRegister` remains the legacy-only entrypoint (used by tests and
 * any caller that already knows the target is legacy); `runRegister` in
 * `register-dispatch.ts` is the protocol-dispatching entrypoint the
 * extension uses.
 */

import type { AtuinStateSnapshot } from "../state/types";
import { accountError } from "./errors";
import { hostOf, prepareLegacyAccountTarget, runSessionKeyFlow } from "./login";
import type { AtuinLoginDeps, LoginKeyKind } from "./login";

export interface LegacyRegisterOptions {
  /** Optional server address (`/atuin:register <url>`). */
  addressArg?: string;
}

export interface LegacyRegisterResult {
  /** Effective sync address the session was created against. */
  address: string;
  /** Display host for notifications. */
  server: string;
  protocol: "legacy";
  /** How the encryption key was obtained. */
  key: LoginKeyKind;
  /** `remote` = verified against the record index; `unreachable` = finalized
   *  anyway after a transient verification failure (upstream behavior). */
  keyVerified: "remote" | "unreachable";
  configChanged: boolean;
}

export function assertRegistrationAuthState(
  snapshot: AtuinStateSnapshot,
): void {
  if (snapshot.auth.loggedIn || snapshot.auth.state === "legacy") {
    throw accountError(
      "account.already-logged-in",
      "already logged in to an Atuin account; log out first (/atuin:logout or the Atuin CLI)",
    );
  }
}

function cancelled(): ReturnType<typeof accountError> {
  return accountError("account.cancelled", "registration cancelled");
}

export interface RegisterCredentials {
  username: string;
  email: string;
  password: string;
}

/**
 * Username/email/password-twice prompts shared by the legacy `POST
 * /register` flow and Hub direct `POST /api/v0/register` — upstream
 * `NewPassword::Register` confirms the typed password and a mismatch bails
 * rather than looping (`account-passwords-differ`). All prompts run before
 * any network call, so a mismatch leaves no partial state.
 */
export async function promptRegisterCredentials(
  deps: AtuinLoginDeps,
): Promise<RegisterCredentials> {
  const { prompts } = deps;

  const usernameRaw = await prompts.text({ title: "Atuin username" });
  if (usernameRaw === undefined) throw cancelled();
  const username = usernameRaw.trim();
  if (username === "") {
    throw accountError("account.username-required", "username is required");
  }

  // Upstream prompts for an email without validating it; an empty answer is
  // sent through as "".
  const emailRaw = await prompts.text({
    title: "Atuin email",
    placeholder: "you@example.com",
  });
  if (emailRaw === undefined) throw cancelled();
  const email = emailRaw.trim();

  const password = await prompts.secret({
    title: "Atuin password",
    allowEmpty: false,
  });
  if (password === undefined) throw cancelled();
  if (password.trim() === "") {
    throw accountError("account.password-required", "password is required");
  }
  const confirmation = await prompts.secret({
    title: "Confirm password",
    allowEmpty: false,
  });
  if (confirmation === undefined) throw cancelled();
  if (confirmation !== password) {
    throw accountError(
      "account.password-mismatch",
      "passwords did not match — registration cancelled",
    );
  }

  return { username, email, password };
}

/**
 * The prepared-target surface the legacy register session needs. Both
 * `PreparedLogin` (protocol dispatch) and `PreparedLegacyAccountTarget`
 * (legacy-only wrapper) satisfy it.
 */
export interface LegacyRegisterSessionTarget {
  /** Post-config-write snapshot (re-inspected when config.toml changed). */
  snapshot: AtuinStateSnapshot;
  /** Effective sync address after env/config resolution. */
  effectiveAddress: string;
  configChanged: boolean;
}

/**
 * Run the legacy registration session for an already-prepared target:
 * auth guard, credential prompts, `POST /register`, and the shared
 * key-verification flow. Exported for the protocol dispatcher
 * (`register-dispatch.ts`); `runLegacyRegister` wraps it with the
 * legacy-only target preparation.
 */
export async function runLegacyRegisterSession(
  deps: AtuinLoginDeps,
  target: LegacyRegisterSessionTarget,
): Promise<LegacyRegisterResult> {
  const { snapshot, effectiveAddress, configChanged } = target;

  // -- Auth guard -----------------------------------------------------------
  // Upstream refuses registration for Hub, legacy, and Hub-via-CLI sessions
  // alike; `loggedIn` covers all of them (any session meta key present).
  assertRegistrationAuthState(snapshot);

  // -- Credentials ----------------------------------------------------------
  const { username, email, password } = await promptRegisterCredentials(deps);

  // -- Register + shared key-verification flow -------------------------------
  const flow = await runSessionKeyFlow(deps, snapshot, {
    effectiveAddress,
    configChanged,
    createSession: async (client) =>
      (await client.register(username, email, password)).session,
  });

  return {
    address: effectiveAddress,
    server: hostOf(effectiveAddress),
    protocol: "legacy",
    key: flow.key,
    keyVerified: flow.keyVerified,
    configChanged,
  };
}

/**
 * Run the legacy registration flow end to end. Throws `AtuinAccountError` on
 * any failure or cancellation; returns a secret-free result on success.
 *
 * Legacy-only: Hub targets are rejected during target preparation — the
 * protocol dispatcher (`runRegister`) routes them to the Hub register flow.
 */
export async function runLegacyRegister(
  deps: AtuinLoginDeps,
  options: LegacyRegisterOptions = {},
): Promise<LegacyRegisterResult> {
  assertRegistrationAuthState(deps.inspectState());
  const target = await prepareLegacyAccountTarget(deps, options.addressArg);
  return runLegacyRegisterSession(deps, target);
}
