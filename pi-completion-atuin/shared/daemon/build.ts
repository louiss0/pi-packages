/**
 * Parsing and verification of the `x-atuin-build` header value.
 *
 * Upstream (`crates/atuin-daemon/src/grpc/versioning.rs`, tag v18.30.0)
 * stamps every request and response with the sender's build string —
 * `CARGO_PKG_VERSION` plus `+<git-sha>` (and optional `.desktop-capture`)
 * when built from a git checkout, e.g. `18.30.0+a4c2f00`. The daemon refuses
 * requests whose build does not exactly match its own, except `Shutdown`.
 *
 * This package does not have an upstream build of its own, so it cannot
 * *claim* a build. Instead it verifies that the answering daemon is a
 * supported pinned 18.30.x build and then presents that verified build
 * string on subsequent calls — the only way the strict version layer
 * accepts them. A build is only ever echoed after verification; arbitrary
 * or future builds are never impersonated.
 */

/**
 * The daemon release line this package is pinned to (`PINNED_ATUIN_VERSION`
 * in `shared/state/types.ts` is `"18.30.x"`). Only daemon builds in this
 * line are accepted for direct IPC.
 */
export const SUPPORTED_DAEMON_MAJOR = 18;
export const SUPPORTED_DAEMON_MINOR = 30;

const BUILD_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface DaemonBuildInfo {
  /** The raw `x-atuin-build` value, echoed back on verified calls. */
  raw: string;
  /**
   * The version portion before any `+` build metadata, including a
   * prerelease suffix — e.g. `18.30.0` or `18.30.0-rc.1`. This is what
   * `StatusReply.version` reports (the crate `VERSION`).
   */
  version: string;
  major: number;
  minor: number;
  patch: number;
}

/**
 * Parse an `x-atuin-build` value. Returns `undefined` for anything that is
 * not a well-formed semver build string (the upstream format always is one:
 * `version[+metadata]` where metadata is dot-separated identifiers).
 */
export function parseDaemonBuild(raw: string): DaemonBuildInfo | undefined {
  const match = BUILD_RE.exec(raw);
  if (match === null) {
    return undefined;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  const plus = raw.indexOf("+");
  return {
    raw,
    version: plus === -1 ? raw : raw.slice(0, plus),
    major,
    minor,
    patch,
  };
}

/** Whether the build is in the pinned 18.30.x daemon line. */
export function isSupportedDaemonBuild(build: DaemonBuildInfo): boolean {
  return (
    build.major === SUPPORTED_DAEMON_MAJOR &&
    build.minor === SUPPORTED_DAEMON_MINOR
  );
}
