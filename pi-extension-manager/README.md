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
- User preferences use `@juanibiapina/pi-extension-settings`; operational state
  stays in package-owned files.

## License

MIT
