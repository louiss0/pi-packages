/**
 * Shared daemon coexistence guard for account mutations (issue #68).
 *
 * Login, register, logout, and password change all mutate key/session or
 * account state that a running Atuin daemon also owns — upstream routes
 * those mutations through the CLI/daemon boundary, never beside a live
 * daemon. This guard is the fail-closed decision every account flow shares:
 *
 * - `snapshot.daemon` (pidfile + pid liveness) is only a suspicion. When
 *   `probeDaemon` is wired, verified IPC is the ground truth: a verified
 *   daemon blocks even when the heuristic sees nothing (missing or stale
 *   pidfile), and an unverifiable probe beside a suspicious heuristic
 *   still fails closed.
 * - Without a probe the heuristic alone decides — except that a daemon
 *   suspected with `[daemon] disabled` now also blocks, matching
 *   upstream's daemon-agnostic key checks.
 *
 * Callers own the "enabled but verified stopped" notice (its wording is
 * operation-specific) — this helper only throws `account.daemon-active`.
 */

import { safeDaemonProbe, type DaemonProbe } from "../daemon/routing";
import type { AtuinStateSnapshot } from "../state/types";
import { accountError } from "./errors";

/**
 * Throw `account.daemon-active` when a daemon may be running; resolve when
 * the daemon is verified (or heuristically) absent. `daemon` is
 * `snapshot.daemon`; `probeDaemon` is the optional verified-IPC probe.
 */
export async function assertDaemonClearForAccountMutation(
  probeDaemon: DaemonProbe | undefined,
  daemon: AtuinStateSnapshot["daemon"],
): Promise<void> {
  if (!daemon.enabled && daemon.state === "not-running") {
    return;
  }

  if (probeDaemon !== undefined) {
    const probe = await safeDaemonProbe(probeDaemon);
    if (probe.kind === "verified") {
      probe.session.close();
      throw accountError(
        "account.daemon-active",
        `a verified Atuin daemon (build ${probe.session.info.build}, pid ${probe.session.info.pid}) is running; key and session changes must go through the atuin CLI — stop it with \`atuin daemon stop\` and retry, or run the equivalent \`atuin\` command directly`,
      );
    }
    if (probe.kind !== "not-running" || daemon.state !== "not-running") {
      const why =
        probe.kind === "not-running"
          ? `the pidfile reports daemon state "${daemon.state}" but no daemon answered IPC`
          : `daemon IPC is unverifiable (${probe.kind}: ${probe.detail})`;
      throw accountError(
        "account.daemon-active",
        `the Atuin daemon is enabled but its state could not be verified — ${why}; refusing to change key/session state directly. Stop the daemon with \`atuin daemon stop\` or run the equivalent \`atuin\` command`,
      );
    }
    // Verified absent: the probe found nothing listening and the pidfile
    // heuristic agrees — the daemon is genuinely stopped.
    return;
  }

  if (daemon.state !== "not-running") {
    throw accountError(
      "account.daemon-active",
      daemon.state === "running"
        ? "the Atuin daemon appears to be running; key and session changes must go through the atuin CLI — stop it with `atuin daemon stop` and retry, or run the equivalent `atuin` command directly"
        : "the Atuin daemon's state could not be verified; refusing to change key/session state directly — stop the daemon with `atuin daemon stop` or run the equivalent `atuin` command",
    );
  }
}
