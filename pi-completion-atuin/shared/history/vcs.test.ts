import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findVcsRoot, workspaceRootFor, type VcsProbeDeps } from "./vcs";

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "atuin-vcs-test-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const deps: VcsProbeDeps = {
  exists: (path) => existsSync(path),
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  readText: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  canonicalize: (path) => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  },
};

describe("findVcsRoot", () => {
  it("returns undefined outside any repository", () => {
    // Stub deps keep this deterministic: the real temp dir could live under
    // a dotfiles repo on some machines.
    const noVcs: VcsProbeDeps = {
      exists: () => false,
      isFile: () => false,
      readText: () => undefined,
      canonicalize: (path) => path,
    };
    expect(findVcsRoot(join(dir, "plain", "deep"), noVcs)).toBeUndefined();
  });

  it("finds a git checkout root from a nested directory", () => {
    const repo = join(dir, "repo");
    const nested = join(repo, "a", "b");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    expect(findVcsRoot(nested, deps)).toBe(repo);
  });

  it("prefers the nearest ancestor when repos nest", () => {
    const outer = join(dir, "outer");
    const inner = join(outer, "inner");
    mkdirSync(join(outer, ".git"), { recursive: true });
    mkdirSync(join(inner, ".git"), { recursive: true });
    mkdirSync(join(inner, "sub"), { recursive: true });
    expect(findVcsRoot(join(inner, "sub"), deps)).toBe(inner);
  });

  it("treats a jj workspace as its own root", () => {
    const ws = join(dir, "jjws");
    mkdirSync(join(ws, ".jj", "repo"), { recursive: true });
    mkdirSync(join(ws, "sub"), { recursive: true });
    expect(findVcsRoot(join(ws, "sub"), deps)).toBe(ws);
  });

  it("resolves a linked git worktree to the main worktree root", () => {
    // Layout mirrors `git worktree add`:
    //   main/.git/                     (real git dir)
    //   main/.git/worktrees/feature/commondir -> "../.."
    //   wt/.git                        (file: "gitdir: <main>/.git/worktrees/feature")
    const main = join(dir, "main");
    const wt = join(dir, "wt");
    const gitdir = join(main, ".git", "worktrees", "feature");
    mkdirSync(gitdir, { recursive: true });
    mkdirSync(join(main, ".git"), { recursive: true });
    writeFileSync(join(gitdir, "commondir"), "../..\n");
    mkdirSync(join(wt, "sub"), { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${gitdir}\n`);

    const found = findVcsRoot(join(wt, "sub"), deps);
    expect(found).toBe(realpathSync(main));
  });

  it("keeps the checkout dir when the gitfile cannot be resolved", () => {
    const wt = join(dir, "broken-wt");
    mkdirSync(join(wt, "sub"), { recursive: true });
    writeFileSync(join(wt, ".git"), "not a gitdir pointer\n");
    expect(findVcsRoot(join(wt, "sub"), deps)).toBe(wt);
  });

  it("keeps the checkout dir for a bare-repo commondir", () => {
    const main = join(dir, "bare-main");
    const wt = join(dir, "bare-wt");
    const gitdir = join(main, "objects-store"); // commondir not named .git
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, "commondir"), "..\n");
    mkdirSync(join(wt, "sub"), { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${gitdir}\n`);
    expect(findVcsRoot(join(wt, "sub"), deps)).toBe(wt);
  });
});

describe("workspaceRootFor", () => {
  it("prefers the VCS root and falls back to cwd", () => {
    expect(workspaceRootFor({ cwd: "/a/b", vcsRoot: "/a" })).toBe("/a");
    expect(workspaceRootFor({ cwd: "/a/b" })).toBe("/a/b");
  });
});
