import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  recordImplicitAssertion,
  unpackEncryptedData,
} from "../crypto/envelope";
import {
  createNodeMetaDeps,
  META_KEY_SESSION,
  openMetaStore,
} from "../state/meta";
import { BACKUP_DIR_NAME } from "../state/backup";
import {
  AUTHOR_KIND_AGENT,
  AUTHOR_KIND_USER,
  serializeHistoryCreateRecord,
  type HistoryRecordFields,
} from "./record";
import {
  createHistoryRecorder,
  createNodeHistoryRecorderDeps,
  type HistoryRecorder,
  type HistoryRecorderDeps,
  type HistoryRecordNotice,
  type ShellExecOperations,
} from "./recorder";

const START_NS = 1_700_000_000_000_000_000n;
const STEP_NS = 2_000_000n;

let dir: string;
let dataDir: string;
let key: AtuinKey;
let now: bigint;
let idCounter: number;
let notices: { message: string; level: string }[];
const recorders: HistoryRecorder[] = [];

function makeDeps(
  overrides: Partial<HistoryRecorderDeps> = {},
): HistoryRecorderDeps {
  return createNodeHistoryRecorderDeps({
    env: { ATUIN_HOME: dir },
    homeDir: dir,
    cwd: dir,
    hostname: "testhost",
    username: "alice",
    nowNs: () => now,
    generateId: () =>
      `00000000-0000-7000-8000-${String(++idCounter).padStart(12, "0")}`,
    notify: (message, level) => notices.push({ message, level }),
    ...overrides,
  });
}

function makeRecorder(
  overrides: Partial<HistoryRecorderDeps> = {},
): HistoryRecorder {
  const recorder = createHistoryRecorder({ deps: makeDeps(overrides) });
  recorders.push(recorder);
  return recorder;
}

/** Logged-in home: ATUIN_HOME/data with meta.db session + key file. */
function makeLoggedInHome(): void {
  dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  key = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
  writeFileSync(join(dataDir, "key"), key.encode(), "utf8");
  const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
  meta.set(META_KEY_SESSION, "test-session-token");
  meta.close();
}

function makeOps(exitCode: number | null = 0): {
  ops: ShellExecOperations;
  calls: { command: string; cwd: string }[];
} {
  const calls: { command: string; cwd: string }[] = [];
  return {
    calls,
    ops: {
      exec: async (command, cwd) => {
        calls.push({ command, cwd });
        now += STEP_NS;
        return { exitCode };
      },
    },
  };
}

const EXEC_OPTIONS = { onData: () => undefined };

function historyRows(): Record<string, unknown>[] {
  const path = join(dataDir, "history.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    return db
      .prepare("SELECT * FROM history ORDER BY timestamp")
      .all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function storeRows(): Record<string, unknown>[] {
  const path = join(dataDir, "records.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    return db.prepare("SELECT * FROM store ORDER BY idx").all() as Record<
      string,
      unknown
    >[];
  } finally {
    db.close();
  }
}

function backupComplete(): boolean {
  return existsSync(join(dataDir, BACKUP_DIR_NAME, "COMPLETE"));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-recorder-"));
  now = START_NS;
  idCounter = 0;
  notices = [];
});

afterEach(() => {
  for (const recorder of recorders.splice(0)) recorder.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("createHistoryRecorder — gating", () => {
  it("is disabled (silently) when meta.db does not exist", () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const recorder = makeRecorder();
    expect(recorder.status).toBe("disabled");
    expect(recorder.detail).toContain("meta.db");
    expect(notices).toHaveLength(0);
  });

  it("is disabled (silently) when meta.db has no session", () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    meta.close();
    const recorder = makeRecorder();
    expect(recorder.status).toBe("disabled");
    expect(recorder.detail).toContain("session");
    expect(notices).toHaveLength(0);
  });

  it("is disabled with a warning when the key file is missing", () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    meta.set(META_KEY_SESSION, "token");
    meta.close();
    const recorder = makeRecorder();
    expect(recorder.status).toBe("disabled");
    expect(recorder.detail).toContain("key");
    expect(notices.some((n) => n.level === "warning")).toBe(true);
  });
});

describe("createHistoryRecorder — recording pipeline", () => {
  it("records finished commands record-first into records.db + history.db", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    expect(recorder.status).toBe("ready");

    const workdir = join(dir, "work");
    mkdirSync(workdir, { recursive: true });
    const { ops, calls } = makeOps(0);
    const wrapped = recorder.wrapExec(ops, "ls -la", workdir);

    const first = await wrapped.exec("ls -la", workdir, EXEC_OPTIONS);
    expect(first.exitCode).toBe(0);
    expect(calls).toEqual([{ command: "ls -la", cwd: workdir }]);

    // Second command: series idx must advance to 1.
    const second = await recorder
      .wrapExec(makeOps(1).ops, "git status", workdir)
      .exec("git status", workdir, EXEC_OPTIONS);
    expect(second.exitCode).toBe(1);

    // --- plaintext materialization -------------------------------------
    const rows = historyRows();
    expect(rows).toHaveLength(2);
    const [r1, r2] = rows as [Record<string, unknown>, Record<string, unknown>];

    expect(r1["command"]).toBe("ls -la");
    expect(r1["exit"]).toBe(0n);
    expect(r1["cwd"]).toBe(workdir);
    expect(r1["session"]).toBe("00000000-0000-7000-8000-000000000001");
    expect(r1["hostname"]).toBe("testhost:alice");
    expect(r1["author"]).toBe("alice");
    expect(r1["shell"]).toBe("bash");
    expect(r1["author_kind"]).toBe(1n);
    expect(r1["intent"]).toBeNull();
    expect(BigInt(r1["timestamp"] as bigint)).toBe(START_NS);
    expect(BigInt(r1["duration"] as bigint)).toBe(STEP_NS);

    expect(r2["command"]).toBe("git status");
    expect(r2["exit"]).toBe(1n);

    // --- encrypted record store ------------------------------------------
    const stores = storeRows();
    expect(stores).toHaveLength(2);
    expect(stores[0]!["idx"]).toBe(0n);
    expect(stores[1]!["idx"]).toBe(1n);
    expect(stores[0]!["tag"]).toBe("history");
    expect(stores[0]!["version"]).toBe("v2");
    expect(stores[0]!["host"]).toBe("00000000-0000-7000-8000-000000000003");

    // The encrypted payload must decode to exactly the plaintext row's
    // record encoding — record-first consistency.
    const s1 = stores[0]!;
    const encrypted = unpackEncryptedData({
      data: s1["data"] as Uint8Array,
      cek: s1["cek"] as Uint8Array,
    });
    const plaintext = decryptSync(
      encrypted,
      key,
      recordImplicitAssertion({
        id: s1["id"] as string,
        idx: Number(s1["idx"]),
        version: s1["version"] as string,
        tag: s1["tag"] as string,
        host: s1["host"] as string,
      }),
    );
    const expected: HistoryRecordFields = {
      id: r1["id"] as string,
      timestampNs: BigInt(r1["timestamp"] as bigint),
      durationNs: BigInt(r1["duration"] as bigint),
      exit: Number(r1["exit"]),
      command: r1["command"] as string,
      cwd: r1["cwd"] as string,
      session: r1["session"] as string,
      cmdOrigin: r1["hostname"] as string,
      author: r1["author"] as string,
      intent: (r1["intent"] as string | null) ?? undefined,
      shell: r1["shell"] as string,
      authorKind: AUTHOR_KIND_USER,
    };
    expect([...plaintext]).toEqual([...serializeHistoryCreateRecord(expected)]);

    // host_id was persisted to meta.db (simple form) for stable series.
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    try {
      expect(meta.get("host_id")).toBe(
        "00000000-0000-7000-8000-000000000003".replaceAll("-", ""),
      );
    } finally {
      meta.close();
    }

    // One-time owner-only backup ran before the first mutating write.
    expect(backupComplete()).toBe(true);
  });

  it("drops filtered commands without creating stores or backing up", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(0);
    const result = await recorder
      .wrapExec(ops, " ls", dir)
      .exec(" ls", dir, EXEC_OPTIONS);
    expect(result.exitCode).toBe(0);

    expect(historyRows()).toHaveLength(0);
    expect(storeRows()).toHaveLength(0);
    expect(existsSync(join(dataDir, "history.db"))).toBe(false);
    expect(existsSync(join(dataDir, "records.db"))).toBe(false);
    expect(backupComplete()).toBe(false);
    expect(
      notices.some(
        (n) => n.level === "warning" && n.message.includes("filtered"),
      ),
    ).toBe(true);
    // The warning must never leak the command text.
    expect(notices.every((n) => !n.message.includes("ls"))).toBe(true);
  });

  it("does not record a command cancelled before it started", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    const controller = new AbortController();
    controller.abort();

    const { ops, calls } = makeOps(0);
    await expect(
      recorder.wrapExec(ops, "sleep 100", dir).exec("sleep 100", dir, {
        onData: () => undefined,
        signal: controller.signal,
      }),
    ).resolves.toEqual({ exitCode: 0 });
    expect(calls).toHaveLength(1);
    expect(historyRows()).toHaveLength(0);
    expect(storeRows()).toHaveLength(0);
  });

  it("records exit -1 when the run is aborted mid-flight", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    const controller = new AbortController();
    const ops: ShellExecOperations = {
      exec: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    };
    await expect(
      recorder.wrapExec(ops, "sleep 100", dir).exec("sleep 100", dir, {
        onData: () => undefined,
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted");

    const rows = historyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["exit"]).toBe(-1n);
  });

  it("fails open when the record store cannot be opened", async () => {
    makeLoggedInHome();
    const deps = makeDeps();
    const realOpen = deps.openDatabase;
    deps.openDatabase = (path) => {
      if (path.endsWith("records.db")) throw new Error("disk on fire");
      return realOpen(path);
    };
    const recorder = createHistoryRecorder({ deps });
    recorders.push(recorder);
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(0);
    const result = await recorder
      .wrapExec(ops, "ls", dir)
      .exec("ls", dir, EXEC_OPTIONS);
    expect(result.exitCode).toBe(0); // execution result unaffected

    expect(
      notices.some(
        (n) => n.level === "warning" && n.message.includes("failed to record"),
      ),
    ).toBe(true);
    // Warning carries the error message but never the command text.
    expect(notices.every((n) => !n.message.includes('"ls"'))).toBe(true);
  });

  it("honors ATUIN_SESSION / author / intent env overrides", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder({
      env: {
        ATUIN_HOME: dir,
        ATUIN_SESSION: "env-session-1",
        ATUIN_HISTORY_AUTHOR: "carol",
        ATUIN_HISTORY_INTENT: "testing overrides",
      },
    });
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(0);
    await recorder
      .wrapExec(ops, "echo hi", dir)
      .exec("echo hi", dir, EXEC_OPTIONS);

    const rows = historyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["session"]).toBe("env-session-1");
    expect(rows[0]!["author"]).toBe("carol");
    expect(rows[0]!["intent"]).toBe("testing overrides");
    expect(rows[0]!["hostname"]).toBe("testhost:alice");
  });

  it("store_failed=false drops failed commands", async () => {
    makeLoggedInHome();
    writeFileSync(join(dir, "config.toml"), "store_failed = false\n", "utf8");
    const recorder = makeRecorder();
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(1);
    const result = await recorder
      .wrapExec(ops, "false", dir)
      .exec("false", dir, EXEC_OPTIONS);
    expect(result.exitCode).toBe(1);

    expect(historyRows()).toHaveLength(0);
    expect(storeRows()).toHaveLength(0);
    expect(notices.some((n) => n.message.includes("failed-command"))).toBe(
      true,
    );
  });
});

describe("createHistoryRecorder — agent execution recording", () => {
  function recordAgent(
    recorder: HistoryRecorder,
    overrides: Partial<
      Parameters<HistoryRecorder["recordAgentExecution"]>[0]
    > = {},
    reporter?: (notice: HistoryRecordNotice) => void,
  ): void {
    recorder.recordAgentExecution(
      {
        command: "npm test",
        cwd: dir,
        shell: "powershell",
        timestampNs: START_NS,
        durationNs: STEP_NS,
        exitCode: 0,
        ...overrides,
      },
      reporter,
    );
  }

  it("writes agent-attributed rows through the shared record-first path", () => {
    makeLoggedInHome();
    const recorder = makeRecorder({
      // Agent records must not inherit user author/intent env overrides.
      env: {
        ATUIN_HOME: dir,
        ATUIN_HISTORY_AUTHOR: "carol",
        ATUIN_HISTORY_INTENT: "user intent",
      },
    });
    expect(recorder.status).toBe("ready");

    const workdir = join(dir, "agent-work");
    mkdirSync(workdir, { recursive: true });
    recordAgent(recorder, { cwd: workdir, shell: "powershell" });

    const rows = historyRows();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row["command"]).toBe("npm test");
    expect(row["cwd"]).toBe(workdir);
    expect(row["author"]).toBe("pi");
    expect(row["author_kind"]).toBe(BigInt(AUTHOR_KIND_AGENT));
    expect(row["shell"]).toBe("powershell");
    expect(row["intent"]).toBeNull();
    expect(row["exit"]).toBe(0n);
    expect(BigInt(row["timestamp"] as bigint)).toBe(START_NS);
    expect(BigInt(row["duration"] as bigint)).toBe(STEP_NS);
    // cmd_origin/hostname stay the machine identity, session shared with
    // user commands (same stable per-Pi-session id).
    expect(row["hostname"]).toBe("testhost:alice");
    expect(row["session"]).toBe("00000000-0000-7000-8000-000000000001");

    // The encrypted records.db row exists for the same write.
    expect(storeRows()).toHaveLength(1);
    expect(backupComplete()).toBe(true);
  });

  it("shares the Atuin session id with user recordings", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(0);
    await recorder.wrapExec(ops, "ls", dir).exec("ls", dir, EXEC_OPTIONS);
    recordAgent(recorder);

    const rows = historyRows();
    expect(rows).toHaveLength(2);
    // Same-timestamp rows: assert by author_kind, not position.
    const userRow = rows.find(
      (r) => r["author_kind"] === BigInt(AUTHOR_KIND_USER),
    );
    const agentRow = rows.find(
      (r) => r["author_kind"] === BigInt(AUTHOR_KIND_AGENT),
    );
    expect(userRow).toBeDefined();
    expect(agentRow).toBeDefined();
    expect(userRow!["session"]).toBe(agentRow!["session"]);
  });

  it("stores exit -1 when the exit code is unobserved", () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    recordAgent(recorder, { exitCode: null });
    const rows = historyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["exit"]).toBe(-1n);
  });

  it("routes structured notices to the provided reporter, not deps.notify", () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    const agentNotices: HistoryRecordNotice[] = [];

    recordAgent(recorder, { command: " ls" }, (n) => agentNotices.push(n));

    expect(agentNotices).toEqual([
      { kind: "filtered", reason: "leading-space" },
    ]);
    expect(historyRows()).toHaveLength(0);
    // deps.notify (the `notices` array) saw nothing — aggregation owns it.
    expect(notices).toHaveLength(0);
  });

  it("falls back to deps.notify when no reporter is given", () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    recordAgent(recorder, { command: " ls" });
    expect(
      notices.some(
        (n) => n.level === "warning" && n.message.includes("filtered"),
      ),
    ).toBe(true);
  });

  it("is a no-op on a disabled recorder", () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const recorder = makeRecorder();
    expect(recorder.status).toBe("disabled");
    const agentNotices: HistoryRecordNotice[] = [];
    recordAgent(recorder, {}, (n) => agentNotices.push(n));
    expect(agentNotices).toHaveLength(0);
    expect(historyRows()).toHaveLength(0);
  });
});

describe("createHistoryRecorder — fail-open under a broken notify sink", () => {
  const throwingNotify = (): HistoryRecorderDeps["notify"] => () => {
    throw new Error("notify sink exploded");
  };

  it("still resolves exec when a filtered command's warning cannot be delivered", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder({ notify: throwingNotify() });
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(0);
    // Leading space → filtered → the notice sink throws. Recording must
    // stay fail-open: the shell result is returned untouched.
    const result = await recorder
      .wrapExec(ops, " ls", dir)
      .exec(" ls", dir, EXEC_OPTIONS);
    expect(result.exitCode).toBe(0);
    expect(historyRows()).toHaveLength(0);
    expect(storeRows()).toHaveLength(0);
  });

  it("still resolves exec when the record write AND the notify sink fail", async () => {
    makeLoggedInHome();
    const deps = makeDeps({ notify: throwingNotify() });
    const realOpen = deps.openDatabase;
    deps.openDatabase = (path) => {
      if (path.endsWith("records.db")) throw new Error("disk on fire");
      return realOpen(path);
    };
    const recorder = createHistoryRecorder({ deps });
    recorders.push(recorder);
    expect(recorder.status).toBe("ready");

    const { ops } = makeOps(0);
    const result = await recorder
      .wrapExec(ops, "ls", dir)
      .exec("ls", dir, EXEC_OPTIONS);
    expect(result.exitCode).toBe(0);
  });

  it("surfaces the original abort error, not the notify failure", async () => {
    makeLoggedInHome();
    const deps = makeDeps({ notify: throwingNotify() });
    const realOpen = deps.openDatabase;
    deps.openDatabase = (path) => {
      if (path.endsWith("records.db")) throw new Error("disk on fire");
      return realOpen(path);
    };
    const recorder = createHistoryRecorder({ deps });
    recorders.push(recorder);

    const controller = new AbortController();
    const ops: ShellExecOperations = {
      exec: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    };
    await expect(
      recorder.wrapExec(ops, "sleep 100", dir).exec("sleep 100", dir, {
        onData: () => undefined,
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted");
  });

  it("does not throw from recordAgentExecution when the reporter throws", () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    expect(() =>
      recorder.recordAgentExecution(
        {
          command: " ls",
          cwd: dir,
          shell: "bash",
          timestampNs: START_NS,
          durationNs: STEP_NS,
          exitCode: 0,
        },
        () => {
          throw new Error("reporter exploded");
        },
      ),
    ).not.toThrow();
  });
});

describe("createHistoryRecorder — startup purity", () => {
  it("performs no writes before the first recordable command", () => {
    makeLoggedInHome();
    const recorder = makeRecorder();
    expect(recorder.status).toBe("ready");

    // Session start resolves gates only: no history.db/records.db stores,
    // no backup directory, and no meta.db host_id mutation.
    expect(existsSync(join(dataDir, "history.db"))).toBe(false);
    expect(existsSync(join(dataDir, "records.db"))).toBe(false);
    expect(existsSync(join(dataDir, BACKUP_DIR_NAME))).toBe(false);
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    try {
      expect(meta.get("host_id")).toBeUndefined();
    } finally {
      meta.close();
    }

    recorder.close();
    expect(existsSync(join(dataDir, "history.db"))).toBe(false);
    expect(existsSync(join(dataDir, "records.db"))).toBe(false);
    expect(existsSync(join(dataDir, BACKUP_DIR_NAME))).toBe(false);
  });
});

describe("createHistoryRecorder — concurrent recording order", () => {
  it("appends agent executions in event order with observed start times", () => {
    makeLoggedInHome();
    const recorder = makeRecorder();

    // Parallel tool calls finish out of timestamp order; the series idx
    // must follow record (completion/event) order while history rows keep
    // each command's observed start timestamp.
    const base = START_NS;
    recorder.recordAgentExecution({
      command: "cmd-a",
      cwd: dir,
      shell: "bash",
      timestampNs: base,
      durationNs: 5n,
      exitCode: 0,
    });
    recorder.recordAgentExecution({
      command: "cmd-b",
      cwd: dir,
      shell: "bash",
      timestampNs: base - 50n,
      durationNs: 5n,
      exitCode: 1,
    });
    recorder.recordAgentExecution({
      command: "cmd-c",
      cwd: dir,
      shell: "powershell",
      timestampNs: base + 50n,
      durationNs: 5n,
      exitCode: 0,
    });

    const stores = storeRows();
    expect(stores.map((row) => row["idx"])).toEqual([0n, 1n, 2n]);
    // Every execution appended exactly once; store timestamps are each
    // record's own end time (start + duration).
    const stamps = stores
      .map((row) => BigInt(row["timestamp"] as bigint))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(stamps).toEqual([base - 45n, base + 5n, base + 55n]);

    // Plaintext projection keeps each command's own start timestamp.
    const rows = historyRows();
    expect(rows.map((row) => row["command"])).toEqual([
      "cmd-b",
      "cmd-a",
      "cmd-c",
    ]);
    expect(BigInt(rows[0]!["timestamp"] as bigint)).toBe(base - 50n);
    expect(BigInt(rows[1]!["timestamp"] as bigint)).toBe(base);
    expect(BigInt(rows[2]!["timestamp"] as bigint)).toBe(base + 50n);
    expect(rows[1]!["author"]).toBe("pi");
    expect(rows[2]!["shell"]).toBe("powershell");
  });

  it("orders user records by completion when parallel execs finish out of order", async () => {
    makeLoggedInHome();
    const recorder = makeRecorder();

    const pending: {
      command: string;
      resolve: (result: { exitCode: number | null }) => void;
    }[] = [];
    const pendingOps = (): ShellExecOperations => ({
      exec: (command) =>
        new Promise((resolve) => {
          now += STEP_NS;
          pending.push({ command, resolve });
        }),
    });

    const execA = recorder
      .wrapExec(pendingOps(), "cmd-a", dir)
      .exec("cmd-a", dir, EXEC_OPTIONS);
    const execB = recorder
      .wrapExec(pendingOps(), "cmd-b", dir)
      .exec("cmd-b", dir, EXEC_OPTIONS);

    // B started second but finishes first → it claims idx 0.
    now += STEP_NS;
    pending[1]!.resolve({ exitCode: 0 });
    await execB;
    now += STEP_NS;
    pending[0]!.resolve({ exitCode: 0 });
    await execA;

    const stores = storeRows();
    expect(stores.map((row) => row["idx"])).toEqual([0n, 1n]);
    // Append timestamps follow completion order: B's endedAt < A's.
    expect(
      BigInt(stores[0]!["timestamp"] as bigint) <
        BigInt(stores[1]!["timestamp"] as bigint),
    ).toBe(true);

    const rows = historyRows();
    expect(rows.map((row) => row["command"]).sort()).toEqual([
      "cmd-a",
      "cmd-b",
    ]);
    // Each row kept its own observed start time (call order), not finish order.
    const byCommand = new Map(rows.map((row) => [row["command"], row]));
    expect(BigInt(byCommand.get("cmd-a")!["timestamp"] as bigint)).toBe(
      START_NS,
    );
    expect(BigInt(byCommand.get("cmd-b")!["timestamp"] as bigint)).toBe(
      START_NS + STEP_NS,
    );
  });
});
