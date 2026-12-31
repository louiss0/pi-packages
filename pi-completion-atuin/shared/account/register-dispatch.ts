/**
 * Protocol-dispatching registration entrypoint for `/atuin:register` — the
 * register counterpart of `login-dispatch.ts`.
 *
 * `runRegister` resolves the server and the explicit legacy-vs-Hub protocol
 * choice once (daemon guard, wizard prompts, `config.toml` commit), then
 * routes to the matching registration session flow — the same key
 * verification and remote-verify tail either way. Self-hosted servers get
 * an explicit choice (wizard prompt, `sync_protocol` config, or a
 * `hub`/`legacy` env pin); official origins infer Hub unless
 * `sync_protocol = "legacy"` says otherwise — matching upstream
 * `register::Cmd::run`'s `is_hub_sync` branch.
 */

import {
  resolveLoginTarget,
  runWithLoginTarget,
  type AtuinLoginDeps,
} from "./login";
import {
  runHubRegisterSessionFlow,
  type HubRegisterMethod,
  type HubRegisterOptions,
  type HubRegisterResult,
} from "./hub-register";
import {
  assertRegistrationAuthState,
  runLegacyRegisterSession,
  type LegacyRegisterResult,
} from "./register";

export type { HubRegisterMethod, HubRegisterOptions, HubRegisterResult };
export type { LegacyRegisterResult } from "./register";

/** Options accepted by the dispatching `/atuin:register` entrypoint. */
export type RegisterOptions = HubRegisterOptions;

export type RegisterResult = LegacyRegisterResult | HubRegisterResult;

/**
 * Run whichever registration flow the resolved protocol selects. Throws
 * `AtuinAccountError` on any failure or cancellation.
 */
export async function runRegister(
  deps: AtuinLoginDeps,
  options: RegisterOptions = {},
): Promise<RegisterResult> {
  assertRegistrationAuthState(deps.inspectState());
  const resolution = await resolveLoginTarget(deps, options);
  return runWithLoginTarget<RegisterResult>(deps, resolution, (prepared) => {
    if (prepared.protocol === "hub") {
      return runHubRegisterSessionFlow(deps, prepared, options);
    }
    return runLegacyRegisterSession(deps, prepared);
  });
}
