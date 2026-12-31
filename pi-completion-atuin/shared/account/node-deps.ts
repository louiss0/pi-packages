/**
 * Production dependency wiring for the account flows (`runLogin`,
 * `runRegister`, `runAtuinLogout`): real filesystem, real
 * `node:sqlite` handles, global `fetch`, and the one-time backup writer.
 * Prompt and inspection surfaces stay injectable because they depend on the
 * calling extension context.
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";

import { secureRandomBytes } from "../crypto/random";
import { createDaemonIpcProbe } from "../daemon/routing";
import { createNodeBackupDeps } from "../state/backup";
import { createNodeDeps } from "../state/inspect";
import { createNodeMetaDeps } from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import type { HttpFetch } from "./http";
import type { AtuinLoginDeps, LoginPrompts } from "./login";
import type { AtuinLogoutDeps } from "./logout";

let tempCounter = 0;

/** Atomic text write: temp file in the same directory + rename. */
function writeTextFileAtomic(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.${path.split(/[\\/]/).pop() ?? "config"}.atuin-tmp.${process.pid}.${tempCounter++}`,
  );
  const data = Buffer.from(content, "utf8");
  const fd = openSync(tmp, "w", 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

const nodeFetch: HttpFetch = async (url, init) => {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
  return {
    status: response.status,
    headers: { get: (name) => response.headers.get(name) },
    json: () => response.json(),
    text: () => response.text(),
  };
};

function nonemptyEnv(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

/**
 * Best-effort browser opener mirroring upstream `browser_launcher`
 * (`crates/atuin-client/src/hub.rs`): never opens over SSH (the browser
 * would appear on the remote desktop), uses the platform launcher
 * (`open`/`explorer`/`xdg-open`), and returns `false` when no visible
 * browser exists so the caller displays the URL instead.
 */
function createBrowserOpener(
  env: Record<string, string | undefined>,
): (url: string) => boolean {
  return (url) => {
    if (nonemptyEnv(env["SSH_CONNECTION"]) || nonemptyEnv(env["SSH_TTY"])) {
      return false;
    }
    let program: string;
    if (process.platform === "darwin") {
      program = "open";
    } else if (process.platform === "win32") {
      // `cmd /c start` would need quoting for `&` in URLs; explorer takes
      // the URL as-is (upstream comment).
      program = "explorer";
    } else if (
      nonemptyEnv(env["DISPLAY"]) ||
      nonemptyEnv(env["WAYLAND_DISPLAY"])
    ) {
      program = "xdg-open";
    } else {
      return false;
    }
    try {
      // Detached + unref'd: launchers can block until the browser exits,
      // and the auth poll must not wait on them.
      const child = spawn(program, [url], {
        stdio: "ignore",
        detached: true,
      });
      child.on("error", () => {
        // A failed launcher surfaces as `false` only when spawn itself
        // throws; async spawn errors are best-effort like upstream.
      });
      child.unref();
      return true;
    } catch {
      return false;
    }
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface NodeLoginDepsInput {
  prompts: LoginPrompts;
  inspectState: () => AtuinStateSnapshot;
  overrides?: Partial<AtuinLoginDeps>;
}

/** Real host dependencies for `runLegacyLogin`. */
export function createNodeLoginDeps(input: NodeLoginDepsInput): AtuinLoginDeps {
  const inspectDeps = createNodeDeps();
  const metaDeps = createNodeMetaDeps();
  return {
    env: process.env as Record<string, string | undefined>,
    exists: inspectDeps.exists,
    readText: inspectDeps.readText,
    writeTextFile: writeTextFileAtomic,
    makeDir: metaDeps.mkdir,
    openDatabase: metaDeps.openDatabase,
    openSqlite: inspectDeps.openSqlite,
    fetch: nodeFetch,
    prompts: input.prompts,
    inspectState: input.inspectState,
    backup: createNodeBackupDeps(),
    randomBytes: secureRandomBytes,
    openBrowser: createBrowserOpener(
      process.env as Record<string, string | undefined>,
    ),
    hostname: osHostname,
    now: () => Date.now(),
    sleep: defaultSleep,
    // Verified daemon IPC for the coexistence guard (issue #68), aligned
    // to the same env/fs view as `inspectState`.
    probeDaemon: createDaemonIpcProbe({
      env: process.env as Record<string, string | undefined>,
      homeDir: inspectDeps.homeDir,
      cwd: inspectDeps.cwd,
      exists: inspectDeps.exists,
      readText: inspectDeps.readText,
      pidAlive: inspectDeps.pidAlive,
    }),
    ...input.overrides,
  };
}

export interface NodeLogoutDepsInput {
  notify: AtuinLogoutDeps["notify"];
  inspectState: () => AtuinStateSnapshot;
  overrides?: Partial<AtuinLogoutDeps>;
}

/** Real host dependencies for `runAtuinLogout`. */
export function createNodeLogoutDeps(
  input: NodeLogoutDepsInput,
): AtuinLogoutDeps {
  const inspectDeps = createNodeDeps();
  const metaDeps = createNodeMetaDeps();
  return {
    env: process.env as Record<string, string | undefined>,
    exists: inspectDeps.exists,
    mkdir: metaDeps.mkdir,
    openDatabase: metaDeps.openDatabase,
    removeFile: (path) => {
      unlinkSync(path);
    },
    notify: input.notify,
    inspectState: input.inspectState,
    // Verified daemon IPC for the coexistence guard (issue #68).
    probeDaemon: createDaemonIpcProbe({
      env: process.env as Record<string, string | undefined>,
      homeDir: inspectDeps.homeDir,
      cwd: inspectDeps.cwd,
      exists: inspectDeps.exists,
      readText: inspectDeps.readText,
      pidAlive: inspectDeps.pidAlive,
    }),
    ...input.overrides,
  };
}
