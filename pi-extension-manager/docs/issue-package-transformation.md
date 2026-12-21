# Package transformation: standalone resources become packages in one motion

## Summary

`/extmgr install` gains per-type transformation flags —
`--extension-to-package`, `--skill-to-package`, `--prompt-to-package` — that
convert a standalone resource (a loose extension, skill, or prompt outside
Pi's package lifecycle) into a publish-ready Pi package and install it, in
one motion.

Post-slice-1 feature. Decision record:
`pi-extension-manager/docs/adr/0006-package-transformation-moves-standalone-resources-into-scaffolded-packages.md`
Vocabulary: `pi-extension-manager/GLOSSARY.md` (standalone resource, package
transformation)

## Agreed behavior

1. **Command shape**: `/extmgr install <path> [target-folder] --<type>-to-package`.
   Target folder optional; defaults to `<cwd>/<resource-name>/` — a fresh
   folder created where the command runs. No in-place mode: directory
   inputs move their files out into the fresh target, and the input is
   removed when fully emptied. Existing `--project` scope flag applies as
   usual.
2. **Move, never copy**: the resource file leaves its original location and
   lands inside the package's subdirectory for its type. Nothing remains at
   the standalone location — double-loading is impossible by construction.
   Destructive-adjacent by design: anything scripted against the old path
   breaks, but the file is one directory away and the move is reversible.
3. **Scaffold, essentials only**: publish-ready `package.json` (pi manifest,
   `pi-package` keyword, files allowlist, MIT license, version 0.1.0, name
   derived from the resource), README, LICENSE, resource subdirectories
   mirroring the project generator layout (`extensions/`, `prompts/`,
   `skills/<name>/SKILL.md`). No vitest, tsconfig, tsx helper scripts, or
   dependency install.
4. **Composition**: when the target folder is already a valid package, no
   new scaffold — the resource moves into the correct subdirectory of that
   package. Extensions, skills, and prompts accumulate into one package
   across separate invocations.
5. **Hard refusals**: input missing or type-mismatched with the flag
   (.ts/.js for extensions, .md for skills/prompts); target inside Pi's
   top-level resource directories; target non-empty unless already a valid
   package; resource-name collision inside an existing target package.
6. **Install**: the package installs through Pi's normal lifecycle as a
   local source, live-referenced. **Trust review is skipped** — the user is
   the author; documented exception. Output ends with the reload notice.
7. **Skill normalization**: loose `<name>.md` input becomes
   `skills/<name>/SKILL.md`; a skill directory input moves as-is.

## Rejected alternatives (from the grilling session)

- Copy-install (copying local paths into a managed location with snapshot
  and refresh semantics) was designed in round one and killed when move
  semantics made it pointless.
- Scaffolding in place (leaving the original) double-loads the resource.
- Mirroring the full dev-project scaffolding forces a toolchain on users
  converting a single loose file.
- Applying trust review to the user's own file is noise.

## Acceptance scenarios

1. `install ~/.pi/agent/extensions/foo.ts --extension-to-package` run from
   a project directory creates `./foo/` as a valid package containing
   `extensions/foo.ts`, installs it as a local source, and `foo.ts` no
   longer exists at the original path.
2. The same command with `[target-folder]` scaffolds at the given path.
3. A target inside Pi's top-level resource directories is refused with an
   explanation.
4. A non-empty target that is not a valid package is refused.
5. A target that is a valid package receives the resource into the correct
   subdirectory without scaffolding.
6. A resource-name collision inside an existing target package is refused.
7. `--skill-to-package` on `bar.md` produces `skills/bar/SKILL.md` in the
   package.
8. Type mismatch (`--extension-to-package` on a `.md` file) is refused.
9. The installed package appears in `/extmgr list` after reload and Pi
   loads it as a package, not a standalone resource.
10. No trust review output appears for transformations; history records the
    transformation and install without secrets.
