import { execFile } from "node:child_process";

import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";

import {
  BangCommandCompletionProvider,
  CarapaceArgumentCompleter,
  CarapaceCommandCatalog,
  filterCarapaceCandidates,
  type ExecCommand,
} from "../extensions/carapace-completion";

const ITERATIONS = 15;
const LOCAL_FILTER_ITERATIONS = 200;

const exec: ExecCommand = (command, args, options = {}) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 256 * 1024 * 1024,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            stdout,
            stderr,
            code: typeof error.code === "number" ? error.code : 1,
            killed: Boolean(error.killed) || error.name === "AbortError",
            truncated: false,
          });
          return;
        }
        resolve({
          stdout,
          stderr,
          code: 0,
          killed: false,
          truncated: false,
        });
      },
    );
  });

function percentile(sorted: number[], value: number): number {
  return sorted[Math.max(0, Math.ceil(value * sorted.length) - 1)] ?? 0;
}

function summarize(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted.at(-1) ?? 0,
    meanMs: sorted.length === 0 ? 0 : total / sorted.length,
  };
}

async function measureLocalFilter(
  items: AutocompleteItem[],
  partial: string,
): Promise<{ maxMs: number; meanMs: number }> {
  const samples: number[] = [];
  for (let index = 0; index < LOCAL_FILTER_ITERATIONS; index += 1) {
    const started = performance.now();
    filterCarapaceCandidates(items, partial, process.env);
    samples.push(performance.now() - started);
  }
  const summary = summarize(samples);
  return { maxMs: summary.maxMs, meanMs: summary.meanMs };
}

async function main() {
  const version = await exec("carapace", ["--version"]);
  if (version.code !== 0) {
    throw new Error(
      `carapace is unavailable: ${version.stderr.trim() || version.stdout.trim()}`,
    );
  }

  const warmSamples: number[] = [];
  let coldMs = 0;
  let candidates: AutocompleteItem[] = [];
  for (let index = 0; index <= ITERATIONS; index += 1) {
    const completer = new CarapaceArgumentCompleter(exec, {
      cwd: process.cwd(),
    });
    const started = performance.now();
    const items = await completer.getCandidates(["git", "status", "s"], {
      awaitFresh: true,
    });
    const elapsed = performance.now() - started;
    if (index === 0) {
      coldMs = elapsed;
    } else {
      warmSamples.push(elapsed);
    }
    candidates = items ?? [];
  }

  const catalog = new CarapaceCommandCatalog(exec);
  await catalog.load();
  const commandItems = catalog.getCached() ?? [];
  const baseProvider = {
    getSuggestions: async () => null,
    applyCompletion: (
      lines: string[],
      cursorLine: number,
      cursorCol: number,
    ) => ({ lines, cursorLine, cursorCol }),
    shouldTriggerFileCompletion: () => false,
  } as unknown as AutocompleteProvider;
  const provider = new BangCommandCompletionProvider(
    baseProvider,
    catalog,
    exec,
    { cwd: process.cwd() },
  );

  const cachedSamples: number[] = [];
  const signal = new AbortController().signal;
  for (let index = 0; index < LOCAL_FILTER_ITERATIONS; index += 1) {
    const started = performance.now();
    await provider.getSuggestions(["!g"], 0, 2, { signal });
    cachedSamples.push(performance.now() - started);
  }

  const argumentFilter = await measureLocalFilter(candidates, "s");
  const commandFilter = await measureLocalFilter(commandItems, "g");
  const warm = summarize(warmSamples);
  const cached = summarize(cachedSamples);
  const failures: string[] = [];

  if (cached.maxMs > 50) {
    failures.push(
      `cached display max ${cached.maxMs.toFixed(2)}ms exceeds 50ms`,
    );
  }
  if (argumentFilter.maxMs > 50 || commandFilter.maxMs > 50) {
    failures.push("local candidate filtering exceeded 50ms");
  }
  if (warm.medianMs > 500) {
    failures.push(
      `warm uncached median ${warm.medianMs.toFixed(2)}ms exceeds 500ms`,
    );
  }
  if (warm.p95Ms > 1_000) {
    failures.push(
      `warm uncached p95 ${warm.p95Ms.toFixed(2)}ms exceeds 1000ms`,
    );
  }
  if (warm.maxMs > 2_500) {
    failures.push(
      `warm uncached max ${warm.maxMs.toFixed(2)}ms exceeds 2500ms`,
    );
  }

  console.log(
    JSON.stringify(
      {
        carapace: version.stdout.trim(),
        platform: process.platform,
        node: process.version,
        coldMs,
        warmUncached: warm,
        cachedDisplay: cached,
        localFilter: {
          argumentCandidates: candidates.length,
          argument: argumentFilter,
          commands: commandItems.length,
          command: commandFilter,
        },
        failures,
      },
      null,
      2,
    ),
  );

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

await main();
