# @code-fixer-23/pi-extension-manager

A Pi extension for managed package discovery, installation review, lifecycle
operations, update awareness, and package-manager-specific dependency build
approval.

This package is the workspace successor to the third-party
`pi-extension-manager` plugin. Its command root is `/extmgr`.

## Status

Slice 1 implements the managed lifecycle core. See:

- [Slice-1 specification](docs/SPEC.md)
- [Implementation status](docs/status.md)
- [Domain glossary](GLOSSARY.md)

## Design highlights

- Pi remains the managed package lifecycle authority.
- npm registry discovery is the first discovery provider.
- npm packages receive tarball inspection before installation.
- pnpm, Bun, and modern npm use separate trust adapters because their approval
  semantics differ.
- Update monitoring checks and notifies; it does not silently install updates.
- Package transformation moves a loose extension, skill, or prompt into a
  publish-ready package scaffold and installs it in one motion:
  `/extmgr install <path> [target] --extension-to-package` (or the skill and
  prompt variants). The file moves rather than copies, so it can never
  double-load; existing packages absorb new resources without re-scaffolding.
- Pi self-update keeps the Pi installation itself current: interactive
  sessions are asked once per day at most when a newer release exists, and a
  confirmed update runs `pi update` in the background immediately. It is
  enabled by default; disabling it means never being asked. Managed packages
  are never auto-updated.
- User preferences use `@juanibiapina/pi-extension-settings`; operational state
  stays in package-owned files.

## License

MIT
