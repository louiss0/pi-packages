/**
 * Daemon mutation routing (issue #68) — the shared seam between the
 * daemon IPC probe and the fail-closed coexistence rules.
 *
 * Mutations that touch daemon-owned state (history deletion, post-sync
 * index rebuild, key/session changes) resolve a verified daemon session
 * through `probeDaemonIpc` when one is reachable, and fail closed with
 * explicit `atuin` CLI instructions when the daemon's state cannot be
 * verified. `DaemonProbe` is the injectable shape every consumer takes;
 * `createDaemonIpcProbe` builds the real probe aligned to the caller's
 * env/fs view.
 */

import type { DaemonSession } from "./client";
import {
  createNodeDaemonIpcDeps,
  probeDaemonIpc,
  type DaemonIpcDeps,
  type DaemonProbeResult,
} from "./service";

/**
 * Async daemon-IPC probe injected into mutation-routing consumers. Resolves
 * the `probeDaemonIpc` discriminated union; implementations may throw, in
 * which case consumers treat the result as `unreachable` (fail closed).
 */
export type DaemonProbe = () => Promise<DaemonProbeResult>;

/**
 * Run a probe defensively: a thrown error becomes `unreachable` so callers
 * never have to distinguish "probe failed" from "daemon absent".
 */
export async function safeDaemonProbe(
  probe: DaemonProbe,
): Promise<DaemonProbeResult> {
  try {
    return await probe();
  } catch (error) {
    return {
      kind: "unreachable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Real daemon IPC probe aligned to the caller's env/fs view. Fields the
 * caller does not supply (`uid`, `isWindows`, `socketInUse`) come from the
 * host via `createNodeDaemonIpcDeps`.
 */
export function createDaemonIpcProbe(
  overrides?: Partial<DaemonIpcDeps>,
): DaemonProbe {
  const deps = createNodeDaemonIpcDeps(overrides);
  return () => probeDaemonIpc(deps);
}

/**
 * What a mutation should do about the daemon, resolved once per call:
 *
 * - `direct` — no verified daemon owns the store; mutate locally.
 * - `daemon` — a verified pinned daemon answered; route the mutation
 *   through `session` (the caller owns `session.close()`).
 * - `blocked` — daemon state is enabled-but-unverifiable or a live daemon
 *   was detected without a verified session; `detail` carries the
 *   fail-closed instructions for the user.
 */
export type DaemonRoute =
  | { kind: "direct" }
  | { kind: "daemon"; session: DaemonSession }
  | { kind: "blocked"; detail: string };

/**
 * Shared fail-closed suffix for blocked daemon mutations: names the CLI
 * escape hatches so the user is never left without a next step.
 */
export function daemonBlockedInstructions(cliCommand: string): string {
  return (
    `a running Atuin daemon owns this state and its IPC could not be verified — ` +
    `stop the daemon with \`atuin daemon stop\`, run \`${cliCommand}\`, or ` +
    `disable \`[daemon] enabled\` in config.toml`
  );
}
