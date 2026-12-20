# pi-extension-manager: managed package lifecycle and trust approvals

> Status: approved design for slice 1, published as
> [issue #13](https://github.com/louiss0/pi-packages/issues/13). This document
> records requirements, not a claim that the implementation is complete.

## Problem statement

Pi already has a package manager, but package discovery, installation review,
lifecycle-script approval, update awareness, and package inspection are spread
across separate command-line and package-manager concepts. The third-party
`pi-extension-manager` plugin proved that users want a unified extension-facing
surface, but it predates modern Pi resource filtering, modern npm/pnpm/Bun
script-trust features, and this workspace's shared settings and UI components.

Supply-chain trust is the central complication. Installing a Pi package can
introduce executable extension code, while installing its dependencies can run
arbitrary lifecycle scripts. npm, pnpm, and Bun all expose different approval
models, different granularity, and different enforcement guarantees. A useful
manager must make those differences visible instead of pretending they are one
uniform security model.

## Solution

Build `@code-fixer-23/pi-extension-manager` as this workspace's successor to
the third-party manager. It exposes `/extmgr`, delegates managed package
lifecycle operations to Pi, discovers packages through the npm registry in the
first slice, performs pre-install trust review, and implements
package-manager-specific build approval adapters for pnpm, Bun, and modern npm.

The first slice is the **managed lifecycle core**. It is not the full final
feature set. Later slices add package-resource filter editing, standalone
extension management, migration import, optional third-party discovery, and
pnpm agent-skill approval.

## Approved vocabulary

Use [../GLOSSARY.md](../GLOSSARY.md). In particular, the feature is an update
**monitor**, not an auto-updater, and trust review is evidence presentation,
not a malware scan or guarantee.

## Slice 1 requirements

### Identity and command surface

1. The workspace package is `pi-extension-manager`, published as
   `@code-fixer-23/pi-extension-manager`.
2. The extension command root is `/extmgr`.
3. The command surface mirrors familiar verbs from the old `/extensions`
   command where useful, with corrections rather than exact compatibility.
4. `auto-update` is not carried forward as a name; the feature is
   `update-monitor` because it checks and notifies rather than upgrading
   silently.
5. Interactive sessions may use a TUI built with the workspace's
   `pi-form-components` package.
6. Non-interactive, print, JSON, or RPC contexts receive safe text commands
   rather than a TUI-only workflow.

### Managed package lifecycle

7. Slice 1 supports managed packages from npm, git, and local sources.
8. Slice 1 supports global and project install scopes.
9. Install, remove, update, list/show, verification, path, and history-style
   inspection are part of the managed lifecycle core.
10. Pi remains the lifecycle authority: `/extmgr` uses Pi's package-management
    behavior rather than maintaining a parallel npm/git/local installer.
11. Local packages are not copied or dependency-installed by `/extmgr`; Pi's
    own local-package semantics remain authoritative.
12. After mutations, the extension uses Pi's supported reload behavior rather
    than claiming that a full Pi restart is always required.

### Discovery

13. npm registry search is the only enabled discovery provider in slice 1.
14. Discovery is implemented behind a provider seam so the unofficial
    pi-package-index or another provider can be added later without changing
    command behavior.
15. npm metadata enrichment is shown where available, including version,
    description, license, repository, release timing, deprecation, and download
    or maintenance evidence exposed by the registry.
16. The unofficial pi-package-index is not enabled in slice 1 because it is a
    third-party evidence source rather than authoritative Pi infrastructure.

### Pre-install trust review

17. Installing a package through `/extmgr` first presents a detailed trust
    review.
18. The review includes source and resolved version, commit, or path;
    repository, license, author or publisher, release age, deprecation,
    downloads, and maintenance evidence where available; declared Pi resources;
    dependency summary; and exact lifecycle script contents when knowable.
19. npm packages are inspected as tarballs before installation.
20. Local packages are inspected directly from their files.
21. git packages are resolved and fetched for inspection before installation
    where technically possible. If Pi cannot consume the exact reviewed git
    artifact through its lifecycle API, that limitation is surfaced instead of
    claiming perfect review-before-install.
22. Trust review is evidence for a user decision. It is not represented as a
    malware scan, sandbox, or safety guarantee.

### Build approval across package managers

23. Build approval is available after install/update operations and later in a
    dedicated approvals view.
24. Users see exact lifecycle script contents before approving or denying a
    build.
25. Approval decisions, including breadth and manager-specific limitations, are
    recorded in history.
26. The extension uses package-manager-specific trust adapters rather than
    flattening all managers into a false lowest-common-denominator model.

#### pnpm

27. pnpm 11 and newer are supported with capability detection.
28. Build-script approval is implemented first.
29. pnpm 12.11+ agent-skill permission requests are detected and reported as
    deferred/unsupported in slice 1; they are not silently ignored.
30. Where pnpm supports the distinction, users choose exact-version approval or
    broader package-name approval.
31. git dependency approval is exact-artifact only. Repository-wide blanket
    trust is not offered.
32. Dependency builds inside managed git checkouts are included when the
    dependency itself is a supported registry or exact artifact.

#### Bun

33. Bun approval support is included in slice 1 because Pi supports Bun.
34. Bun trust is explicitly name-only. The UI warns that trusting a name also
    trusts future versions of that package name.
35. Managed Bun roots are initialized with `trustedDependencies: []` so Bun's
    curated default allowlist does not bypass review.
36. Initial Bun automation covers npm-registry dependencies only.
37. Bun git, tarball, file, and link dependency cases are detected and marked
    manual or unsupported rather than automated unsafely.

#### npm

38. Modern npm approval support uses `allowScripts`, `npm approve-scripts`, and
    `npm deny-scripts` where those capabilities exist.
39. npm 12+ is treated as enforcing review-before-execution because dependency
    scripts are blocked by default.
40. npm 11.16+ is supported only in advisory/retroactive mode. The UI warns
    that a script may already have executed before approval.
41. npm versions without capable approval commands are reported as unsupported
    rather than represented as secure.
42. Denied npm scripts use explicit denials where npm supports them.

### Legacy package-manager state

43. Pi's `npmCommand` remains authoritative for future package operations.
44. If an install root is shaped for a different package manager than the
    effective `npmCommand`, `/extmgr` reports a legacy install root.
45. For a pnpm-shaped root while effective `npmCommand` is npm, `/extmgr`
    explains the mismatch and offers to write `npmCommand: ["pnpm"]` to Pi
    settings, continue in npm mode with warnings, or cancel.
46. Pi settings are never rewritten silently.

### Update monitor and history

47. Update monitoring is enabled on a daily schedule by default.
48. The monitor checks and notifies only; it never installs updates without a
    separate user action.
49. Package mutations, build approval decisions, resource-filter mutations in
    later slices, migration actions, failures, source, scope, and relevant
    metadata are recorded in history.
50. Secrets and raw command output are not recorded in history.

### Settings and operational state

51. User-editable preferences use the shared
    `@juanibiapina/pi-extension-settings` store.
52. Private operational state, caches, update-monitor bookkeeping, migration
    state, and history live in files owned by this package.
53. Resource filtering will eventually use Pi-native settings exclusions rather
    than renaming files to `.disabled`.

### Old-plugin detection

54. Slice 1 detects an installed unscoped `pi-extension-manager` package and
    `.extmgr-cache` state.
55. Slice 1 explains the overlap and that guided migration exists as a later
    step.
56. Full migration later means: ask for confirmation, import compatible
    preferences/history read-only, and show exact manual uninstall steps. The
    old package is never removed automatically.

## Security boundaries and honest limitations

57. `/extmgr` is not a sandbox and does not control package-manager operations
    performed outside it.
58. Pi's built-in package commands, direct package-manager commands, and other
    extensions can bypass `/extmgr` review.
59. The extension can inspect and report externally caused state afterward, but
    cannot retroactively prevent code that already executed.
60. npm 11 advisory mode, Bun name-only trust, and unsupported non-registry Bun
    sources are labeled as weaker than pnpm/npm-12 review-before-execution.
61. The extension must not silently approve builds, broaden approval scope, or
    rewrite package-manager policy.

## Explicitly deferred

62. Editing package-resource filters for extensions, skills, prompts, and
    themes.
63. Standalone extension file and directory management, including
    trash-and-confirm deletion.
64. Guided migration import from the old plugin.
65. Optional pi-package-index discovery.
66. pnpm agent-skill approval automation.
67. Yarn support, because Pi does not support Yarn as a managed package-manager
    backend.

## Acceptance scenarios

Slice 1 is acceptable when the following are demonstrably true:

1. A user can discover an npm Pi package, inspect its trust evidence and npm
   tarball contents, and choose whether to install it in global or project
   scope.
2. A user can install, inspect, update, and remove managed npm, git, and local
   packages through `/extmgr` without bypassing Pi's package lifecycle.
3. On a pnpm-managed install, blocked dependency scripts are shown with exact
   contents and can be allowed or denied with user-selected breadth.
4. On a Bun-managed install, registry dependency scripts are blocked by an
   initially empty trust list, shown exactly, and trusted only with an explicit
   name-only warning.
5. On npm 12+, dependency scripts remain blocked until approval; on npm
   11.16+, the advisory/retroactive warning is visible before approval.
6. Pending approvals remain visible after the initiating operation through the
   approvals view.
7. The update monitor reports available updates without applying them.
8. History records mutations and approval decisions without secrets or raw
   command output.
9. A legacy pnpm-shaped install root under an npm-effective `npmCommand`
   produces the agreed prompt and never a silent settings rewrite.
10. Non-interactive use never requires the interactive TUI.
11. The old third-party manager is detected without being removed or imported
    automatically.
