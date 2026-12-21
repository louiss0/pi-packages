# pi-extension-manager status

Slice 1 is specified in [SPEC.md](SPEC.md), published as
[issue #13](https://github.com/louiss0/pi-packages/issues/13).
Pi self-update automation is specified in
[issue #14](https://github.com/louiss0/pi-packages/issues/14) and
[ADR 0005](adr/0005-pi-self-update-is-confirmed-at-startup-and-applied-immediately.md).
Package transformation is specified in
[issue #15](https://github.com/louiss0/pi-packages/issues/15) and
[ADR 0006](adr/0006-package-transformation-moves-standalone-resources-into-scaffolded-packages.md).

## Implemented

- Package transformation: `/extmgr install <path> [target-folder]
  --extension-to-package|--skill-to-package|--prompt-to-package` moves a
  standalone resource into a publish-ready package scaffold and installs it
  as a local source in one motion. Targets inside Pi's top-level resource
  directories are refused; existing packages receive new resources without
  re-scaffolding. Trust review is skipped because the user is the author.
- Pi self-update, enabled by default: interactive sessions check
  `pi.dev/api/latest-version` at most once per day and ask before updating.
  A confirmed update starts a detached `pi update` immediately in the
  background; refusal means not today. Package-name migrations are
  notify-only. Outcomes are reported at the next launch.
- Managed npm/git/local install, remove, update, list, show, path, and verify
  commands in global and project scopes through Pi's package lifecycle.
- npm discovery and registry metadata enrichment behind a provider seam.
- Pre-install trust review with npm tarball inspection, direct local
  inspection, and git fetch/commit inspection.
- npm installs use the exact reviewed version; git installs use the exact
  reviewed commit while Pi settings retain the requested mutable source for
  future update monitoring.
- pnpm, Bun, and modern npm build-approval capability detection and adapters.
- Dedicated approvals view with exact script contents where recoverable.
- pnpm pending-build detection combines CLI output with
  `node_modules/.pnpm-workspace-state-v1.json`; newer agent-skill permission
  requests are detected and reported as deferred.
- Daily check-and-notify update monitor.
- Mutation and approval history in package-owned operational state.
- Shared-store preferences and legacy install-root detection/remediation.
- Old third-party manager/package-cache detection.
- Interactive menu, approval multi-select, and non-interactive text commands.

## Known slice-1 limitations

- Update operations use Pi's configured mutable package sources; detailed
  pre-install trust review is guaranteed for explicit installs, not yet for
  every package reached by a bulk update.
- Local packages remain live paths, so review evidence can become stale if the
  files change afterward.
- pnpm agent-skill approval requests are visible but must still be handled
  outside `/extmgr`.
- Command/UI behavior has unit coverage only around core parsing and approval
  adapters; end-to-end Pi-session coverage is still thin.

## Deferred after slice 1

The deferred boundary is defined in [SPEC.md](SPEC.md): package-resource
filter editing, standalone extension management, migration import, optional
pi-package-index discovery, pnpm agent-skill approval automation, and Yarn
support.
