---

status: accepted
date: 2026-12-21
---

# 0006 — Package transformation moves standalone resources into scaffolded packages

`/extmgr install` gains per-type transformation flags —
`--extension-to-package`, `--skill-to-package`, `--prompt-to-package` — that
convert a standalone resource into a publish-ready Pi package and install it
in one motion. The resource file is _moved_, never copied.

## Context

Users write loose extensions, skills, and prompts in Pi's top-level resource
directories and eventually want them as proper packages: installable,
removable, publishable, bundled with related resources. The path there is
manual scaffolding work, and the design went through real forks in a grilling
session:

1. **Copy-install was designed, then killed.** Round one chose copy-install —
   copying a local path into a managed location instead of Pi's live
   reference — as a separate feature with snapshot and refresh semantics.
   Once move semantics entered the design, copy-install became pointless:
   after the move, the package directory _is_ the canonical location, Pi
   live-references it, edits apply on reload, and there is no staleness
   problem at all. The snapshot/refresh machinery was discarded before
   implementation. Pi's local-source semantics remain authoritative —
   nothing here parallels them.
2. **Move eliminates double-loading by construction.** The alternative —
   scaffolding around a resource left in place — means a resource inside
   `~/.pi/agent/extensions/` keeps loading standalone _and_ loads again
   through the installed package. Moving the file out leaves nothing behind
   to double-load. The price: transformation is destructive-adjacent. The
   loose original no longer exists at its old path, which breaks anything
   scripted against it. The file is one directory away inside the package,
   so the move is reversible, but it is not transparent.
3. **Scaffolding mirrors the project generators' layout, not their weight.**
   `create-pi-package` produces a development project: vitest, tsconfig,
   tsx helper scripts, npm dependencies. Transformation produces essentials
   only — publish-ready `package.json` (pi manifest, `pi-package` keyword,
   files allowlist, license), README, resource subdirectories — because
   converting a loose file should not force a dev toolchain onto users who
   may never want one. extmgr runs inside Pi on end-user machines and cannot
   invoke the workspace generators; the templates are replicated and will
   drift from upstream over time. That drift is accepted.
4. **Trust review is skipped — the user is the author.** The review pipeline
   exists to present evidence about third-party artifacts before install.
   Reviewing the file the user just pointed at, written by them, is noise.
   This is the one documented exception to every-install-is-reviewed.
5. **Composition over fragmentation.** A transformation whose target is
   already a valid package adds the resource to it instead of scaffolding a
   new one — otherwise related resources fragment into one package per file
   and Pi packages can never bundle extensions with their skills and prompts.

## Decision

Three flags on `/extmgr install`, one per resource type, with an optional
positional target folder defaulting to `<cwd>/<resource-name>/` — a fresh
folder created where the command runs, matching how scaffolding tools
behave. There is no in-place mode: directory inputs move their files out
into the fresh target, leaving the input empty (removed when fully
emptied). An early draft defaulted to a sibling of the input, which made
the target unpredictable and — worse — refused the flagship use case:
transforming a loose extension out of `~/.pi/agent/extensions/` would have
scaffolded right back into that directory. Hard refusals: input missing or
type-mismatched with the flag; target inside Pi's top-level resource
directories; target non-empty unless it is already a valid package;
resource-name collision in an existing target package. The scaffolded
package is installed through Pi's normal lifecycle as a local source,
live-referenced, in the selected install scope.

## Consequences

- The standalone-resource vocabulary generalizes: skills and prompts live
  loose in the same top-level directories extensions do.
- Users lose nothing reversible but must expect the move: the file is not
  where it was, and relative-path assumptions in other tools break.
- Packages created this way are publish-ready in structure only — metadata
  like repository fields needs human attention before npm publication.
- If the workspace generators evolve, the embedded templates drift; updating
  them is a manual sync.
- Future resource types follow the same pattern: one flag per type, move
  semantics, composition into existing packages.
