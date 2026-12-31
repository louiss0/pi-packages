/**
 * Pi-free port of Atuin 18.30.x `atuin_common::utils::in_vcs_repo`
 * (`crates/atuin-common/src/utils.rs`) for `FilterMode::Workspace` scope
 * resolution.
 *
 * Walks ancestors of `cwd` looking for `.jj/repo` (jj workspace root) or
 * `.git` (git checkout). A linked git worktree's `.git` file is followed
 * through `gitdir:`/`commondir` back to the main worktree so all worktrees
 * share one workspace scope, exactly like upstream.
 *
 * All host interaction is injected so tests run against fixture trees.
 */

import { basename, dirname, join, resolve } from "node:path";

export interface VcsProbeDeps {
  /** `fs.existsSync`-equivalent: any filesystem entry (file, dir, link). */
  exists: (path: string) => boolean;
  /** `fs.statSync().isFile()`-equivalent, following symlinks. */
  isFile: (path: string) => boolean;
  /** Read a file as UTF-8; `undefined` when missing/unreadable. */
  readText: (path: string) => string | undefined;
  /** Canonicalize (realpath) a path; `undefined` when it cannot resolve. */
  canonicalize: (path: string) => string | undefined;
}

/**
 * Directories from `startDir` upward, inclusive, stopping at the filesystem
 * root — the JS equivalent of Rust's `Path::ancestors()` over a non-empty
 * absolute path.
 */
function* ancestorDirs(startDir: string): Generator<string> {
  let dir = startDir;
  for (;;) {
    yield dir;
    const parent = dirname(dir);
    if (parent === dir || parent === "") {
      return;
    }
    dir = parent;
  }
}

/**
 * Resolve a linked worktree's `.git` file back to the main worktree root,
 * mirroring upstream `resolve_git_worktree`:
 *
 * - `.git` that is not a file (a real git dir) → `undefined`, the checkout
 *   dir itself is the workspace root.
 * - `.git` file without a `gitdir: ` pointer, an unreadable gitdir, or a
 *   `commondir` that does not end in `.git` (bare repo) → `undefined`.
 * - Otherwise the parent of the canonicalized `commondir`.
 */
function resolveGitWorktree(
  dir: string,
  deps: VcsProbeDeps,
): string | undefined {
  const gitPath = join(dir, ".git");
  if (!deps.isFile(gitPath)) {
    return undefined;
  }
  const contents = deps.readText(gitPath);
  if (contents === undefined || !contents.startsWith("gitdir: ")) {
    return undefined;
  }
  const gitdirTarget = contents.slice("gitdir: ".length).trim();
  // `Path::join` upstream: an absolute gitdir replaces the base, so `resolve`
  // (not `join`) is the faithful port — git writes absolute paths on Windows.
  const gitdir = deps.canonicalize(resolve(dir, gitdirTarget));
  if (gitdir === undefined) {
    return undefined;
  }
  const commondirText = deps.readText(join(gitdir, "commondir"));
  if (commondirText === undefined) {
    return undefined;
  }
  const commondir = deps.canonicalize(resolve(gitdir, commondirText.trim()));
  if (commondir === undefined) {
    return undefined;
  }
  // A bare repository's commondir is not named `.git` — no shared worktree.
  if (basename(commondir) !== ".git") {
    return undefined;
  }
  const root = dirname(commondir);
  return root === "" ? undefined : root;
}

/**
 * The nearest repository root at or above `startDir`, whichever VCS owns it —
 * upstream `in_vcs_repo`. A git worktree resolves to the main repo's root; a
 * jj workspace keeps its own root. Returns `undefined` outside any repo.
 */
export function findVcsRoot(
  startDir: string,
  deps: VcsProbeDeps,
): string | undefined {
  const start = resolve(startDir);
  for (const dir of ancestorDirs(start)) {
    if (deps.exists(join(dir, ".jj", "repo"))) {
      return dir;
    }
    if (deps.exists(join(dir, ".git"))) {
      return resolveGitWorktree(dir, deps) ?? dir;
    }
  }
  return undefined;
}

/**
 * The `FilterMode::Workspace` scope prefix upstream computes as
 * `Context::workspace_root()`: the VCS root when one was detected, `cwd`
 * otherwise.
 */
export function workspaceRootFor(context: {
  cwd: string;
  vcsRoot?: string;
}): string {
  return context.vcsRoot ?? context.cwd;
}
