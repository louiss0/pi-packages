/**
 * Pi-free port of the Atuin 18.30.x daemon-index frecency
 * (`crates/atuin-daemon/src/search/index/core/command.rs`
 * `CommandData::compute_frecency`) plus the spec's cwd boost.
 *
 * Frecency balances how often a command ran (`ln(runs) * 20`, capped at 100)
 * with how recently it last ran (age-in-hours buckets from 100 down to 5),
 * scaled by the upstream `search.*_score_multiplier` settings (all 1.0 by
 * default). The cwd boost is a spec addition on top: commands with at least
 * one run in the current directory get their frecency multiplied. It is a
 * ranking-only adjustment applied after the hard filter modes have already
 * restricted the corpus, so it can reorder but never admit a row a filter
 * excluded.
 */

import { nowNs as wallClockNowNs } from "../time";
import type {
  CommandRunStats,
  FrecencyMultipliers,
  RankedCommand,
} from "./types";

const NANOS_PER_SECOND = 1_000_000_000n;
const SECONDS_PER_HOUR = 3600;

/** Upstream `Search` defaults: every multiplier is 1.0. */
export const DEFAULT_FRECENCY_MULTIPLIERS: FrecencyMultipliers = {
  recency: 1,
  frequency: 1,
  frecency: 1,
};

/**
 * Default cwd boost: a command with runs in the current directory scores
 * 2x its frecency. Spec-fixed surface, tunable per query.
 */
export const DEFAULT_CWD_FRECENCY_BOOST = 2;

/** Floor division for possibly-negative nanosecond timestamps. */
function floorDivNanos(nanos: bigint, divisor: bigint): bigint {
  const q = nanos / divisor;
  return nanos % divisor !== 0n && nanos < 0n ? q - 1n : q;
}

function recencyScore(ageHours: bigint): number {
  // Upstream match on `age_hours` (i64): the buckets are inclusive ranges.
  if (ageHours <= 0n) {
    return 100;
  }
  if (ageHours <= 6n) {
    return 90;
  }
  if (ageHours <= 24n) {
    return 70;
  }
  if (ageHours <= 72n) {
    return 50;
  }
  if (ageHours <= 168n) {
    return 30;
  }
  if (ageHours <= 720n) {
    return 15;
  }
  return 5;
}

/**
 * Upstream `compute_frecency`: recency bucket + dampened frequency, scaled
 * by the multipliers and rounded to an integer score. `nowNs` is the
 * evaluation instant in Unix nanoseconds; `lastTimestampNs` the command's
 * newest run. Multipliers are clamped to >= 0 like upstream's
 * `FrecencyMultipliers::from(&Search)`.
 */
export function computeFrecency(
  runs: number,
  lastTimestampNs: bigint,
  nowNs: bigint,
  multipliers: FrecencyMultipliers = DEFAULT_FRECENCY_MULTIPLIERS,
): number {
  const nowSeconds = floorDivNanos(nowNs, NANOS_PER_SECOND);
  const lastSeconds = floorDivNanos(lastTimestampNs, NANOS_PER_SECOND);
  const ageSeconds = nowSeconds > lastSeconds ? nowSeconds - lastSeconds : 0n;
  const ageHours = ageSeconds / BigInt(SECONDS_PER_HOUR);

  const recency = recencyScore(ageHours);
  const frequency = Math.min(Math.log(Math.max(runs, 1)) * 20, 100);

  const m = {
    recency: Math.max(0, multipliers.recency),
    frequency: Math.max(0, multipliers.frequency),
    frecency: Math.max(0, multipliers.frecency),
  };
  return Math.round(
    (recency * m.recency + frequency * m.frequency) * m.frecency,
  );
}

/** Apply the cwd boost: ranking-only, never a filter. */
export function applyCwdBoost(
  frecency: number,
  cwdRuns: number,
  cwdBoost: number,
): number {
  return cwdRuns > 0 ? frecency * cwdBoost : frecency;
}

/**
 * Order ranked commands: score desc, then newest run desc, then command text
 * asc for a deterministic total order (upstream has no further tiebreak —
 * daemon index order is insertion order, which we cannot reproduce).
 */
export function compareRankedCommands(
  a: Pick<RankedCommand, "score" | "lastTimestampNs" | "command">,
  b: Pick<RankedCommand, "score" | "lastTimestampNs" | "command">,
): number {
  if (a.score !== b.score) {
    return b.score - a.score;
  }
  if (a.lastTimestampNs !== b.lastTimestampNs) {
    return a.lastTimestampNs > b.lastTimestampNs ? -1 : 1;
  }
  return a.command < b.command ? -1 : a.command > b.command ? 1 : 0;
}

/** Score one command's aggregate stats into a `RankedCommand` shell (the
 * representative row is attached by the store). */
export function scoreCommandStats(
  stats: CommandRunStats,
  options?: {
    nowNs?: bigint;
    cwdBoost?: number;
    frecencyMultipliers?: FrecencyMultipliers;
  },
): { score: number } {
  const nowNs = options?.nowNs ?? wallClockNowNs();
  const frecency = computeFrecency(
    stats.runs,
    stats.lastTimestampNs,
    nowNs,
    options?.frecencyMultipliers ?? DEFAULT_FRECENCY_MULTIPLIERS,
  );
  return {
    score: applyCwdBoost(
      frecency,
      stats.cwdRuns,
      options?.cwdBoost ?? DEFAULT_CWD_FRECENCY_BOOST,
    ),
  };
}
