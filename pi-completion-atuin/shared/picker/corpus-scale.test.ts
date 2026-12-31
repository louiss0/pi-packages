/**
 * Scale regression for the picker corpus (issue #69): a real `history.db`
 * fixture proves the full-corpus scan stays complete, keeps the event
 * loop responsive, honours cancellation, and never mutates the file —
 * the picker must remain usable on large Atuin histories.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  historyRow,
  makeHistoryDb,
  type HistoryFixtureRow,
} from "../../test/history-fixtures";
import { openAtuinHistoryStore } from "../history/store";
import type { HistoryQueryContext } from "../history/types";
import {
  buildPickerCorpus,
  PickerCorpusCancelled,
  type PickerCorpusQuery,
} from "./corpus";

const ROWS = 20_000;
const COMMANDS = 200;
/** Documented budget: fixture construction excluded, like store.test.ts. */
const SCAN_BUDGET_MS = 15_000;

const T0 = 1_700_000_000_000_000_000n;
const NOW_NS = T0 + BigInt(ROWS) * 1_000_000n;

const CONTEXT: HistoryQueryContext = {
  session: "sess-scale",
  cwd: "/work/project",
  host: "myhost",
};
const QUERY: PickerCorpusQuery = { context: CONTEXT, modes: ["global"] };

let dir: string;
let dbPath: string;
let bytesBefore: Buffer;

function scaleRows(): HistoryFixtureRow[] {
  const rows: HistoryFixtureRow[] = [];
  const cwds = ["/work/project", "/work/project/sub", "/elsewhere"];
  for (let i = 0; i < ROWS; i += 1) {
    rows.push(
      historyRow({
        id: `bulk-${i}`,
        command: `cmd-${i % COMMANDS}`,
        cwd: cwds[i % cwds.length]!,
        session: "sess-scale",
        hostname: "myhost:alice",
        timestamp: T0 + BigInt(i) * 1_000_000n,
      }),
    );
  }
  return rows;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-picker-scale-"));
  dbPath = join(dir, "history.db");
  makeHistoryDb(dbPath, scaleRows());
  bytesBefore = readFileSync(dbPath);
}, 120_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openStore() {
  const result = openAtuinHistoryStore(dbPath);
  if (!result.ok) {
    throw new Error(
      `scale fixture failed to open: ${result.unavailable.detail}`,
    );
  }
  return result.store;
}

describe("picker corpus at scale (real history.db)", () => {
  it("scans the full corpus without truncation and leaves the file untouched", {
    timeout: 60_000,
  }, async () => {
    const store = openStore();
    try {
      const start = performance.now();
      const corpus = await buildPickerCorpus(store, QUERY, {
        nowNs: NOW_NS,
      });
      const elapsedMs = performance.now() - start;

      // No silent cap: every execution row lands in the corpus.
      expect(corpus.rows).toHaveLength(ROWS);
      expect(corpus.ids).toHaveLength(ROWS);
      expect(new Set(corpus.ids).size).toBe(ROWS);
      expect(corpus.byId.size).toBe(ROWS);
      expect(elapsedMs).toBeLessThan(SCAN_BUDGET_MS);
    } finally {
      store.close();
    }

    // The read-only scan must not mutate history.db (no journal, no
    // checkpoint side-effects).
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
  });

  it("keeps the event loop responsive while scanning", {
    timeout: 60_000,
  }, async () => {
    const store = openStore();
    try {
      let beats = 0;
      const heartbeat = setInterval(() => {
        beats += 1;
      }, 5);
      try {
        await buildPickerCorpus(store, QUERY, { nowNs: NOW_NS });
      } finally {
        clearInterval(heartbeat);
      }
      // Chunked yields let timers/IO run during the scan — a synchronous
      // scan would produce zero beats.
      expect(beats).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  it("cancels mid-scan via AbortSignal", { timeout: 60_000 }, async () => {
    const store = openStore();
    const controller = new AbortController();
    try {
      let yields = 0;
      await expect(
        buildPickerCorpus(store, QUERY, {
          nowNs: NOW_NS,
          signal: controller.signal,
          yieldToEventLoop: async () => {
            yields += 1;
            if (yields === 2) {
              controller.abort();
            }
            await new Promise((resolve) => {
              setImmediate(resolve);
            });
          },
        }),
      ).rejects.toBeInstanceOf(PickerCorpusCancelled);
    } finally {
      store.close();
    }
  });
});
