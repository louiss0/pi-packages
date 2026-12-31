/**
 * Protocol-dispatching login entrypoint for `/atuin:login`.
 *
 * `runLogin` resolves the server and the explicit legacy-vs-Hub protocol
 * choice once (daemon guard, wizard prompts, `config.toml` commit), then
 * routes to the matching session flow — the same key verification and
 * remote-verify tail either way. Self-hosted servers always get an explicit
 * choice (wizard prompt or `hub`/`legacy` keyword); official origins infer
 * Hub unless `sync_protocol = "legacy"` says otherwise.
 */

import {
  resolveLoginTarget,
  runLegacySessionFlow,
  runWithLoginTarget,
  type AtuinLoginDeps,
  type LegacyLoginResult,
  type LoginOptions,
} from "./login";
import {
  runHubSessionFlow,
  type HubLoginOptions,
  type HubLoginResult,
} from "./hub-login";

export type { LoginOptions } from "./login";
export type { HubLoginOptions, HubLoginResult } from "./hub-login";
export type { LegacyLoginResult } from "./login";

export type LoginResult = LegacyLoginResult | HubLoginResult;

/**
 * Run whichever login flow the resolved protocol selects. Throws
 * `AtuinAccountError` on any failure or cancellation.
 */
export async function runLogin(
  deps: AtuinLoginDeps,
  options: LoginOptions = {},
): Promise<LoginResult> {
  const resolution = await resolveLoginTarget(deps, options);
  return runWithLoginTarget<LoginResult>(deps, resolution, (prepared) => {
    if (prepared.protocol === "hub") {
      // `LoginOptions` is assignable to `HubLoginOptions`: the hub-only fields
      // are all optional.
      return runHubSessionFlow(deps, prepared, options);
    }
    return runLegacySessionFlow(deps, prepared);
  });
}
