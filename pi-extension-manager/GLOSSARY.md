# Extension package management

The vocabulary of `/extmgr`, a manager for Pi packages and the trust decisions
around their dependency lifecycle scripts, and of the automation that keeps the
Pi installation itself current.

## Language

### Packages and resources

**Pi package**:
The installable unit obtained from npm, git, or a local path. A Pi package may
expose extensions, skills, prompts, and themes.
_Avoid_: plugin, extension package

**Managed package**:
A Pi package installed through Pi's package lifecycle and recorded by Pi.
_Avoid_: installed extension, plugin installation

**Package source**:
The origin of a Pi package: the npm registry, a git repository, or a local path.
_Avoid_: registry type, install kind

**Install scope**:
The scope in which a managed package is installed: global or project.
_Avoid_: level, location

**Package resource**:
An extension, skill, prompt, or theme exposed by a Pi package.
_Avoid_: asset, component

**Standalone resource**:
An extension, skill, or prompt file or directory managed outside Pi's package
lifecycle, loaded directly from a top-level resource directory.
_Avoid_: loose extension, loose file, unmanaged package

### Discovery and trust

**Discovery provider**:
A source of searchable package metadata. Discovery metadata is evidence, not a
guarantee of safety or authenticity.
_Avoid_: registry backend, package index

**Trust review**:
The pre-install evidence presented before a user installs a Pi package.
_Avoid_: security scan, safety check

**Artifact inspection**:
Examination of the package artifact being considered for installation: an npm
tarball, a resolved git tree, or local files.
_Avoid_: static analysis, malware scan

**Build approval**:
The decision that permits or denies a dependency's lifecycle scripts.
_Avoid_: install permission, script trust

**Approval decision**:
The recorded outcome of build approval, including whether scripts are allowed
or denied and the breadth of that decision in the relevant package manager.
_Avoid_: trust entry, build setting

### Operations

**Package transformation**:
The move-and-scaffold operation that converts a standalone resource into a
package resource of a new or existing Pi package. The resource file leaves
its original location, so nothing remains to be loaded standalone.
_Avoid_: conversion, promotion

**Update monitor**:
The scheduled check-and-notify workflow for managed package updates. It does
not install updates by itself.
_Avoid_: auto-update, automatic upgrade

**Legacy install root**:
An existing install root whose package-manager shape conflicts with the package
manager Pi is currently configured to use.
_Avoid_: broken installation, stale root

### Pi self-update

**Pi self-update**:
An update of the Pi installation itself, performed by Pi's own update
machinery after the user confirms a once-daily prompt. Pi is not a managed
package, so self-update is outside the managed package lifecycle and carries
no trust review.
_Avoid_: auto-update, pi upgrade

## Related documents

- [SPEC.md](docs/SPEC.md) — the approved slice-1 requirements.
- [docs/adr/](docs/adr/) — package-local decisions.
