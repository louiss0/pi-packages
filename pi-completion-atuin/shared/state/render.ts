/**
 * Pi-free renderer turning an `AtuinStateSnapshot` into the `/atuin` status
 * text. Secret-free by construction: the snapshot never carries token or
 * key material, and this module only formats what it is given.
 */

import type { AtuinStateSnapshot, AtuinStoreInspection } from "./types";

function storeLine(store: AtuinStoreInspection): string {
  const base = `  ${store.kind.padEnd(8)} ${store.state.padEnd(12)}`;
  switch (store.state) {
    case "compatible":
      return `${base} schema v${store.schemaVersion} (${store.appliedMigrations} migrations)`;
    case "missing":
      return `${base} (not initialized)`;
    case "incompatible":
      return `${base} ${store.mismatch ?? ""} — write-incompatible`;
    case "unknown":
      return `${base} ${store.detail ?? "schema unknown"} — write-incompatible`;
  }
}

function authLine(snapshot: AtuinStateSnapshot): string {
  const { auth } = snapshot;
  const parts: string[] = [auth.state];
  if (auth.loggedIn) {
    parts.push("logged in");
  }
  if (auth.hostId !== undefined) {
    parts.push(`host ${auth.hostId}`);
  }
  if (auth.lastSync !== undefined) {
    parts.push(`last sync ${auth.lastSync}`);
  }
  if (auth.syncChoice === "disabled") {
    parts.push("sync off");
  }
  if (auth.detail !== undefined) {
    parts.push(`(${auth.detail})`);
  }
  return parts.join(" · ");
}

/** Render the snapshot as status lines (no trailing newline). */
export function renderAtuinStatus(snapshot: AtuinStateSnapshot): string[] {
  const { config, paths, daemon } = snapshot;
  const lines: string[] = [
    `Atuin ${snapshot.pinnedVersion} · inspected ${snapshot.inspectedAt}`,
    "",
    `Home:     ${paths.atuinHome}${paths.atuinHomeFromEnv ? " (ATUIN_HOME)" : ""}`,
    `Config:   ${paths.configFile}${config.configFileExists ? "" : " (missing)"}`,
    `Data:     ${config.dataDir} (${config.dataDirSource})`,
    `Sync:     ${config.syncAddress}${config.syncAddressValid ? "" : " (invalid URL)"}`,
    `          protocol ${config.protocol} (sync_protocol=${config.syncProtocol}) · mode ${config.syncMode} · auto_sync ${config.autoSync ? "on" : "off"} · freq ${config.syncFrequency}`,
    `Auth:     ${authLine(snapshot)}`,
    `Key:      ${snapshot.key.state} (${snapshot.key.path})${snapshot.key.envOverride ? " · ATUIN_ENCRYPTION_KEY set" : ""}`,
    `Backend:  ${snapshot.backend.configured} → ${snapshot.backend.resolved}`,
    `Daemon:   ${daemon.enabled ? "enabled" : "disabled"}${daemon.autostart ? " · autostart" : ""} · ${daemon.state}${daemon.pid !== undefined ? ` (pid ${daemon.pid}${daemon.version !== undefined ? `, v${daemon.version}` : ""})` : ""}`,
    `          socket ${daemon.socketPath ?? "n/a"}${daemon.socketExists ? " (exists)" : ""} · tcp :${daemon.tcpPort}`,
    `Filters:  secrets_filter ${config.secretsFilter ? "on" : "off"} · history ${config.historyFilterCount} · cwd ${config.cwdFilterCount} · extra headers ${config.extraHeaderCount}`,
    "",
    "Stores:",
    storeLine(snapshot.stores.history),
    storeLine(snapshot.stores.records),
    storeLine(snapshot.stores.meta),
  ];

  const envNotes: string[] = [];
  if (snapshot.environment.secrets.session) {
    envNotes.push("ATUIN_SESSION set");
  }
  if (snapshot.environment.secrets.apiToken) {
    envNotes.push("ATUIN_API_TOKEN set");
  }
  if (config.envOverrides.length > 0) {
    envNotes.push(`config env overrides: ${config.envOverrides.join(", ")}`);
  }
  if (config.parseError !== undefined) {
    envNotes.push(config.parseError);
  }
  if (envNotes.length > 0) {
    lines.push("", ...envNotes.map((note) => `Note:     ${note}`));
  }

  if (snapshot.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of snapshot.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  return lines;
}

/** Render the snapshot as a single block of text. */
export function renderAtuinStatusText(snapshot: AtuinStateSnapshot): string {
  return renderAtuinStatus(snapshot).join("\n");
}
