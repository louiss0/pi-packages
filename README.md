# pi-packages

Nx workspace for Pi packages published under `@code-fixer-23`.

## Projects

- `pi-form-components` — shared package dependency layer
- `pi-bash-tooljack-nu` — Pi extension package
- `pi-agent-resource` — Pi extension package
- `internal/*` — private workspace-only packages
- `tools/pi-generators` — local Nx generators for new packages

## Project Pi settings

`.pi/settings.json` is committed intentionally. It declares
`../pi-completion-atuin` as a project-scoped Pi package, so running Pi from
the repository root loads the local Atuin package directly from this checkout.
That dogfoods the package while it is developed in this workspace and keeps
the same project package declaration available to every clone.

Project settings paths resolve from the `.pi` directory, so
`../pi-completion-atuin` points at the workspace's `pi-completion-atuin`
folder. Pi reads project package declarations only after project trust is
granted because packages can execute extension code. Do not use this file for
personal machine-specific settings; user-level configuration belongs in
`~/.pi/agent/settings.json`.

## Package policy

Public packages use two architectural tags:

- `project:package` — packages other workspace projects may depend on
- `project:extension` — standalone Pi extension packages that may only depend on package-layer projects

And one lifecycle tag set:

- `status:supported`
- `status:deprecated`

Current rule enforcement lives in `eslint.config.mjs` and `tools/validate-package-metadata.mjs`.

### Metadata rules

- extension packages must include the `pi-package` keyword
- package-level `scripts` are not allowed
- runnable tasks belong in `project.json`

### Internal packages

Internal packages live under `internal/*`. They are included in the pnpm
workspace, can be referenced by Nx, and are intentionally excluded from
`nx release` because release groups only select `project:package` and
`project:extension`.

They do not need repository metadata, publish metadata, lifecycle tags, or
architectural tags. They are unbundled implementation packages intended to be
consumed by other workspace packages.

## Generate a new package

Use the local generators instead of scaffolding by hand.

### Extension package

```sh
pnpm nx g @code-fixer-23/pi-generators:extension my-package --no-interactive
```

### Shared package

```sh
pnpm nx g @code-fixer-23/pi-generators:package my-package --no-interactive
```

Generated shared packages publish directly from the package source root. The package target publishes the workspace package folder as-is, with no generated publish-output directory.

### Add prompts or skills too

Both generators always include `extensions` and can also add `prompts` or `skills`.

```sh
pnpm nx g @code-fixer-23/pi-generators:extension my-package \
  --projectFolders prompts skills \
  --runner vitest \
  --no-interactive
```

The generators are built on `@code-fixer-23/create-pi-package` and then normalize the output for this workspace.

## Common commands

```sh
pnpm nx show projects
pnpm nx affected -t lint,typecheck,test,metadata
pnpm nx graph
pnpm nx release --dry-run
```

## Notes

- this repository stays on `main` unless the user asks otherwise
- `pnpm-workspace.yaml` lists package folders explicitly, so generators update it for you
- `tsconfig.json` references are also updated by the generators
- When adding an image or video link use `https://raw.githubusercontent.com/louiss0/pi-packages/main/<package-name>/assets/<image-or-video>`
