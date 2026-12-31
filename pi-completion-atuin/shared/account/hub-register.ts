/**
 * Hub registration for `/atuin:register`, mirroring upstream
 * `crates/atuin/src/command/client/account/register.rs` (`run`, Hub branch)
 * at the pinned 18.30.x boundary.
 *
 * Flow (shares the login flow's prepare/key/finalize phases):
 * 1. `resolveLoginTarget` + `applyLoginTarget` (via `register-dispatch.ts`)
 *    — daemon fail-closed guard, server/protocol selection, targeted
 *    `config.toml` commit.
 * 2. Auth guard: upstream refuses registration when *any* session exists
 *    (`SyncAuth::Hub`, `Legacy`, and `HubViaCli` all bail "log out first") —
 *    stricter than Hub login, which only refuses a Hub session.
 * 3. Key resolution + early persist-plan check, same order as Hub login.
 * 4. Credential acquisition, one of:
 *    - `browser` (default): the upstream interactive path — upstream
 *      delegates to `login::Cmd` with `from_registration: true`, which runs
 *      the same CLI-code browser flow with `signup=1` appended to the
 *      approval URL so the Hub shows its signup page.
 *    - `api`: the headless path — username/email/password prompts, then
 *      `POST /api/v0/register` (`HubAuthClient::register`).
 * 5. `finalizeHubCredentialSession` — the shared session-kind routing:
 *    `hub_session`/`hub_user_id` + Bearer record verification for Hub
 *    tokens, the legacy `session` slot + `Token` record verification and
 *    not-migrated notes for CLI-kind tokens.
 */

import { accountError } from "./errors";
import { createHubClient, type HubClient } from "./hub-http";
import {
  finalizeHubCredentialSession,
  hubSessionKind,
  resolveHubEndpoint,
  runHubBrowserSignIn,
  type HubSessionCredential,
} from "./hub-login";
import {
  hostOf,
  planKeyPersist,
  resolveLoginKey,
  type AtuinLoginDeps,
  type LoginKeyKind,
  type LoginOptions,
  type PreparedLogin,
} from "./login";
import { promptRegisterCredentials } from "./register";

// ---------------------------------------------------------------------------
// Options / result
// ---------------------------------------------------------------------------

/** Hub registration flows: browser sign-up (default) or direct API. */
export type HubRegisterMethod = "browser" | "api";

export interface HubRegisterOptions extends LoginOptions {
  /**
   * Registration flow override; the wizard asks when unset. There is no
   * env-var equivalent — upstream's headless register requires all of
   * `--username`/`--email`/`--password`.
   */
  registerMethod?: HubRegisterMethod;
  /** Poll interval for the browser flow; upstream default is 2s. */
  pollIntervalMs?: number;
  /** Overall browser-flow deadline; upstream default is 10 minutes. */
  authTimeoutMs?: number;
}

export interface HubRegisterResult {
  /** Effective sync address the session was created against. */
  address: string;
  /** Display host for notifications. */
  server: string;
  protocol: "hub";
  registerMethod: HubRegisterMethod;
  /** How the encryption key was obtained. */
  key: LoginKeyKind;
  /** `remote` = verified against the record index; `unreachable` = finalized
   *  anyway after a transient verification failure (upstream behavior). */
  keyVerified: "remote" | "unreachable";
  configChanged: boolean;
}

// ---------------------------------------------------------------------------
// Credential acquisition
// ---------------------------------------------------------------------------

function registerCancelled(): ReturnType<typeof accountError> {
  return accountError("account.cancelled", "registration cancelled");
}

async function promptRegisterMethod(
  deps: AtuinLoginDeps,
): Promise<HubRegisterMethod> {
  const pick = await deps.prompts.select({
    title: "Atuin Hub registration method",
    options: [
      {
        value: "browser",
        label: "Browser sign-up",
        description:
          "create your Hub account in the browser, then approve the sign-in — the same flow the Atuin CLI uses",
      },
      {
        value: "api",
        label: "Direct registration",
        description:
          "register with a username, email, and password without leaving the terminal",
      },
    ],
  });
  if (pick === undefined) throw registerCancelled();
  return pick === "api" ? "api" : "browser";
}

/**
 * Obtain the registration credential: the browser sign-up flow (always a
 * Hub-kind session upstream) or direct API registration routed by
 * `auth_type`/`is_hub_token` like login.
 */
async function obtainRegisterCredential(
  deps: AtuinLoginDeps,
  client: HubClient,
  options: HubRegisterOptions,
): Promise<{ credential: HubSessionCredential; method: HubRegisterMethod }> {
  const method =
    options.registerMethod !== undefined
      ? options.registerMethod
      : await promptRegisterMethod(deps);

  if (method === "api") {
    const credentials = await promptRegisterCredentials(deps);
    const registered = await client.registerAccount(credentials);
    return {
      method,
      credential: {
        token: registered.session,
        ...(registered.userId !== undefined
          ? { userId: registered.userId }
          : {}),
        sessionKind: hubSessionKind(registered.auth, registered.session),
      },
    };
  }

  const completed = await runHubBrowserSignIn(deps, client, options, {
    signup: true,
  });
  return {
    method,
    credential: {
      token: completed.token,
      ...(completed.userId !== undefined ? { userId: completed.userId } : {}),
      // `hub::save_session` always writes the Hub slots for the OAuth flow.
      sessionKind: "hub",
    },
  };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Run the Hub registration session flow for an already-prepared target.
 * Exported for the protocol dispatcher (`register-dispatch.ts`).
 */
export async function runHubRegisterSessionFlow(
  deps: AtuinLoginDeps,
  prepared: PreparedLogin,
  options: HubRegisterOptions = {},
): Promise<HubRegisterResult> {
  const snapshot = prepared.snapshot;

  if (prepared.protocol !== "hub") {
    throw accountError(
      "account.protocol-mismatch",
      `effective sync protocol is "${prepared.protocol}"; expected hub — ` +
        "use the legacy register flow for this server",
    );
  }

  // -- Auth guard ----------------------------------------------------------
  // Upstream refuses registration for Hub, legacy, and Hub-via-CLI sessions
  // alike (`SyncAuth` non-`NotLoggedIn` variants all bail "log out first").
  if (snapshot.auth.loggedIn) {
    throw accountError(
      "account.already-logged-in",
      "already logged in to an Atuin account; log out first (/atuin:logout or the Atuin CLI)",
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
  // Same order as the login flow: resolve the key candidate before the
  // credential exchange so the browser poll cannot stale the prompt.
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

  const { credential, method } = await obtainRegisterCredential(
    deps,
    client,
    options,
  );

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
    registerMethod: method,
    key: finalized.kind,
    keyVerified:
      finalized.verified === "unreachable" ? "unreachable" : "remote",
    configChanged: prepared.configChanged,
  };
}
