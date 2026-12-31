/**
 * Production dependency wiring for `runLegacyLogin`: real filesystem, real
 * `node:sqlite` handles, global `fetch`, and the one-time backup writer.
 * Prompt and inspection surfaces stay injectable because they depend on the
 * calling extension context.
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { secureRandomBytes } from "../crypto/random";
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
    ...input.overrides,
  };
}
