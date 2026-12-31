/**
 * `sync_frequency` duration parsing — the TypeScript mirror of upstream's
 * humantime-plus-bare-seconds handling (`Settings::sync_frequency` at
 * 18.30.x accepts `"5m"`, `300`, `30.0`, `"30"`, and `0`).
 *
 * Strings may be humantime sequences (`"1h 30m"`, `"90s"`) or a bare number
 * of seconds (`"30"`, `"30.0"`). Bare TOML numbers arrive as strings through
 * `inspectConfig`'s tolerant `readString`; numeric values are treated as
 * seconds exactly like upstream's custom deserializer. `0` yields a zero
 * duration (upstream `should_sync` then reports due on every check).
 *
 * Returns milliseconds, or `undefined` for unparseable/negative input —
 * callers decide the fallback (auto-sync treats it as disabled).
 */

const UNIT_SECONDS: Record<string, number> = {
  // humantime crate units
  ns: 1e-9,
  nsec: 1e-9,
  nsecs: 1e-9,
  us: 1e-6,
  usec: 1e-6,
  usecs: 1e-6,
  ms: 1e-3,
  msec: 1e-3,
  msecs: 1e-3,
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  hour: 3600,
  hours: 3600,
  d: 86400,
  day: 86400,
  days: 86400,
  w: 604800,
  week: 604800,
  weeks: 604800,
  // humantime: month = 30.44 days, year = 365.25 days
  M: 2630016,
  month: 2630016,
  months: 2630016,
  y: 31557600,
  year: 31557600,
  years: 31557600,
};

const ITEM_PATTERN = /(\d+(?:\.\d+)?|\.\d+)([A-Za-z]+)/y;
const BARE_SECONDS = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Parse a `sync_frequency` value into milliseconds.
 * `undefined` when the value is not a non-negative duration.
 */
export function parseSyncFrequencyMs(value: string): number | undefined {
  const text = value.trim();
  if (text === "") return undefined;

  // Bare number -> seconds (upstream accepts TOML integers/floats and
  // quoted bare-second strings alike).
  if (BARE_SECONDS.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return seconds * 1000;
  }

  // Humantime: one or more `<number><unit>` items, optional whitespace
  // between them. The whole string must be consumed.
  let offset = 0;
  let totalSeconds = 0;
  let items = 0;
  while (offset < text.length) {
    // Skip inter-item whitespace.
    while (offset < text.length && /\s/.test(text[offset] as string)) {
      offset += 1;
    }
    if (offset >= text.length) break;
    ITEM_PATTERN.lastIndex = offset;
    const match = ITEM_PATTERN.exec(text);
    if (match === null) return undefined;
    const amount = Number(match[1]);
    const unit = UNIT_SECONDS[match[2] as string];
    if (unit === undefined || !Number.isFinite(amount) || amount < 0) {
      return undefined;
    }
    totalSeconds += amount * unit;
    items += 1;
    offset = ITEM_PATTERN.lastIndex;
  }
  if (items === 0 || !Number.isFinite(totalSeconds)) return undefined;
  return totalSeconds * 1000;
}
