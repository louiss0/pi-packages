/**
 * Legacy registration for `/atuin:register`, mirroring upstream
 * `crates/atuin/src/command/client/account/register.rs` (`run` legacy branch)
 * at the pinned 18.30.x boundary.
 *
 * Flow:
 * 1. Shared front half with login (`prepareLegacyAccountTarget`): daemon
 *    guard, server selection, targeted `config.toml` update.
 * 2. Auth guard: upstream refuses registration when *any* session exists
 *    (`SyncAuth::Hub`, `Legacy`, or `HubViaCli` all bail with "log out
 *    first") — stricter than login, which only refuses a legacy session.
 * 3. Username/email prompts, then password twice (upstream
 *    `NewPassword::Register` confirms the typed password).
 * 4. `GET /user/{username}` probe + `POST /register` via the shared client.
 * 5. The returned session enters `runSessionKeyFlow` — the exact same key
 *    resolution, remote verification, wrong-key retry, persistence, and
 *    rollback path as `/atuin:login`.
 */

import { accountError } from "./errors";
import {
  prepareLegacyAccountTarget,
  runSessionKeyFlow,
  type AtuinLoginDeps,
  type LoginKeyKind,
} from "./login";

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

function cancelled(): ReturnType<typeof accountError> {
  return accountError("account.cancelled", "registration cancelled");
}

/**
 * Run the legacy registration flow end to end. Throws `AtuinAccountError` on
 * any failure or cancellation; returns a secret-free result on success.
 */
export async function runLegacyRegister(
  deps: AtuinLoginDeps,
  options: LegacyRegisterOptions = {},
): Promise<LegacyRegisterResult> {
  const { prompts } = deps;
  const target = await prepareLegacyAccountTarget(deps, options.addressArg);
  const { snapshot, effectiveAddress, server, configChanged } = target;

  // -- Auth guard -----------------------------------------------------------
  // Upstream refuses registration for Hub, legacy, and Hub-via-CLI sessions
  // alike; `loggedIn` covers all of them (any session meta key present).
  if (snapshot.auth.loggedIn || snapshot.auth.state === "legacy") {
    throw accountError(
      "account.already-logged-in",
      "already logged in to an Atuin account; log out first (/atuin:logout or the Atuin CLI)",
    );
  }

  // -- Credentials ----------------------------------------------------------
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

  // `NewPassword::Register`: the password is typed twice; a mismatch bails
  // rather than looping (upstream `account-passwords-differ`).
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

  // -- Register + shared key-verification flow -------------------------------
  const flow = await runSessionKeyFlow(deps, snapshot, {
    effectiveAddress,
    configChanged,
    createSession: async (client) =>
      (await client.register(username, email, password)).session,
  });

  return {
    address: effectiveAddress,
    server,
    protocol: "legacy",
    key: flow.key,
    keyVerified: flow.keyVerified,
    configChanged,
  };
}
