/**
 * Verified Atuin daemon gRPC client.
 *
 * Upstream's daemon speaks a strict build-checked protocol
 * (`crates/atuin-daemon/src/grpc/versioning.rs`, tag v18.30.0): every
 * request must carry an `x-atuin-build` header exactly matching the
 * daemon's own build string, and every response is stamped with it. Only
 * `history.History/Shutdown` bypasses the check; `Status` is gated too —
 * a mismatched or missing build is refused `FAILED_PRECONDITION` with the
 * daemon's build in the response metadata.
 *
 * This package has no upstream build of its own, so the handshake is:
 *
 * 1. Call `Status` *without* a build header. A versioned daemon refuses
 *    and stamps the refusal with its build; a daemon from before builds
 *    were exchanged (or a non-Atuin service) answers or fails unstamped.
 * 2. Accept the announced build only when it parses as semver and is in
 *    the pinned 18.30.x line, then re-call `Status` echoing that verified
 *    build and cross-check `StatusReply.version`.
 * 3. Stamp every subsequent call with the verified build — never an
 *    invented or unverified one.
 *
 * All calls carry a deadline: a TCP listener that accepts but never
 * speaks gRPC would otherwise hang the probe forever.
 */

import {
  credentials,
  loadPackageDefinition,
  Metadata,
  status as grpcStatus,
  type CallOptions,
  type ChannelCredentials,
  type ClientUnaryCall,
  type ClientWritableStream,
  type ServiceError,
} from "@grpc/grpc-js";

import { uuidHyphenated } from "../uuid";
import { isSupportedDaemonBuild, parseDaemonBuild } from "./build";
import { AtuinDaemonError } from "./errors";
import { loadDaemonProtos } from "./proto";
import type { DaemonTransport } from "./target";

/** `x-atuin-build` metadata key (upstream `BUILD_HEADER_KEY`). */
export const DAEMON_BUILD_HEADER = "x-atuin-build";

/** Upstream `DELETE_CHUNK_SIZE`: ids per DeleteHistory stream message. */
const DELETE_CHUNK_SIZE = 50_000;

// ---------------------------------------------------------------------------
// Wire surface — narrow structural view over the generated service clients
// ---------------------------------------------------------------------------

export type DaemonUnaryCallback = (
  error: ServiceError | null,
  response?: unknown,
) => void;

export interface DaemonUnaryMethod {
  (
    request: unknown,
    metadata: Metadata,
    options: CallOptions,
    callback: DaemonUnaryCallback,
  ): ClientUnaryCall;
}

export interface DaemonClientStreamingMethod {
  (
    metadata: Metadata,
    options: CallOptions,
    callback: DaemonUnaryCallback,
  ): ClientWritableStream<unknown>;
}

/**
 * The daemon RPC surface this module uses, flattened for testability.
 * `history*` methods map to `history.History`; `searchRebuildIndex` maps to
 * `search.Search` (upstream runs the post-sync index rebuild there).
 */
export interface DaemonWireClients {
  status: DaemonUnaryMethod;
  startHistory: DaemonUnaryMethod;
  endHistory: DaemonUnaryMethod;
  cancelHistory: DaemonUnaryMethod;
  deleteHistory: DaemonClientStreamingMethod;
  loggedIn: DaemonUnaryMethod;
  rebuildIndex: DaemonUnaryMethod;
  close(): void;
}

/** Builds wire clients for a located transport (grpc-js in production). */
export type DaemonWireFactory = (
  transport: DaemonTransport,
) => Promise<DaemonWireClients>;

// ---------------------------------------------------------------------------
// Public session types
// ---------------------------------------------------------------------------

export interface DaemonStatusInfo {
  healthy: boolean;
  /** `StatusReply.version` — the daemon crate version, e.g. `18.30.0`. */
  version: string;
  pid: number;
}

export interface DaemonVerifiedInfo {
  /** The daemon's verified `x-atuin-build` value echoed on every call. */
  build: string;
  version: string;
  healthy: boolean;
  pid: number;
  transport: DaemonTransport;
}

export interface DaemonStartHistoryInput {
  /**
   * Command start, unix nanoseconds. `bigint`/`string` only — the value
   * exceeds `Number.MAX_SAFE_INTEGER`, so a `number` is rejected rather
   * than silently rounded.
   */
  timestampNs: bigint | string;
  command: string;
  cwd: string;
  session: string;
  /** `host:user` command origin (upstream `cmd_origin`). */
  hostname: string;
  author: string;
  intent?: string;
  shell?: string;
  authorKind?: "user" | "agent";
  /**
   * Effective filter overrides; absent means the daemon applies its own
   * `[search]`/secrets settings (upstream `Option<bool>` fields).
   */
  secretsFilter?: boolean;
  stripTrailingWhitespace?: boolean;
}

export interface DaemonEndHistoryResult {
  /** Record-store id of the written record, when reported. */
  recordId?: string;
  /** Row index within the record store (`record_idx`, 0 when absent). */
  recordIdx: number;
}

/** A verified session: every method stamps the verified build header. */
export interface DaemonSession {
  readonly info: DaemonVerifiedInfo;
  status(): Promise<DaemonStatusInfo>;
  /**
   * `StartHistory` — resolves `undefined`-less `{id}` where `id` is absent
   * when the daemon filtered the command out (empty/filtered/secrets).
   */
  startHistory(input: DaemonStartHistoryInput): Promise<{ id?: string }>;
  endHistory(
    id: string,
    exit: number,
    durationNs?: bigint,
  ): Promise<DaemonEndHistoryResult>;
  cancelHistory(id: string): Promise<void>;
  /** `DeleteHistory` — resolves the number of entries processed. */
  deleteHistory(ids: readonly string[]): Promise<number>;
  /** `LoggedIn` — tells the daemon a login saved a session. */
  loggedIn(): Promise<void>;
  /** `search.Search/RebuildIndex` — the post-sync index rebuild op. */
  rebuildIndex(): Promise<void>;
  close(): void;
}

// ---------------------------------------------------------------------------
// Small decode helpers (proto-loader emits plain objects)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Read the single `x-atuin-build` value from response metadata. More than
 * one value is treated as unverifiable (`malformed`) — a strict version
 * layer stamps exactly one.
 */
function announcedBuild(
  metadata: Metadata | undefined,
): { kind: "one"; value: string } | { kind: "none" } | { kind: "many" } {
  if (metadata === undefined) {
    return { kind: "none" };
  }
  const values = metadata.get(DAEMON_BUILD_HEADER);
  if (values.length === 0) {
    return { kind: "none" };
  }
  if (values.length > 1) {
    return { kind: "many" };
  }
  const value = values[0];
  return typeof value === "string" ? { kind: "one", value } : { kind: "many" };
}

function invalidInput(message: string): AtuinDaemonError {
  return new AtuinDaemonError("daemon.invalid-input", message);
}

function rpcError(error: ServiceError): AtuinDaemonError {
  return new AtuinDaemonError(
    "daemon.rpc",
    `daemon RPC failed: ${error.details || `code ${error.code}`}`,
    { grpcCode: error.code, cause: error },
  );
}

// ---------------------------------------------------------------------------
// UUID <-> wire conversion (common.HistoryId / common.RecordId)
// ---------------------------------------------------------------------------

function uuidToBytes(id: string): Uint8Array {
  const hyphenated = uuidHyphenated(id);
  if (hyphenated === undefined) {
    throw invalidInput(`not a UUID: ${JSON.stringify(id)}`);
  }
  const hex = hyphenated.replaceAll("-", "");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function historyIdWire(id: string): { uuid: { value: Uint8Array } } {
  return { uuid: { value: uuidToBytes(id) } };
}

function uuidFromBytes(value: unknown): string | undefined {
  const bytes = value instanceof Uint8Array ? value : undefined;
  if (bytes === undefined || bytes.length !== 16) {
    return undefined;
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Decode `{uuid:{value}}` nested message to a hyphenated UUID string. */
function idFromReply(value: unknown): string | undefined {
  const record = asRecord(value);
  const uuid = asRecord(record?.["uuid"]);
  return uuidFromBytes(uuid?.["value"]);
}

// ---------------------------------------------------------------------------
// Verification handshake
// ---------------------------------------------------------------------------

interface StatusAttempt {
  ok: boolean;
  /** Decoded StatusReply when `ok`. */
  reply?: unknown;
  /** gRPC error when not `ok`. */
  error?: ServiceError;
  /** Build announced in response metadata (success) or error metadata. */
  announced?: ReturnType<typeof announcedBuild>;
}

/**
 * One `Status` call. Captures the announced build from initial metadata on
 * success and from error metadata on failure (trailers-only refusals carry
 * the stamp there).
 */
function callStatus(
  wire: DaemonWireClients,
  metadata: Metadata,
  timeoutMs: number,
): Promise<StatusAttempt> {
  return new Promise((resolve) => {
    let announced: ReturnType<typeof announcedBuild> = { kind: "none" };
    const call = wire.status(
      {},
      metadata,
      { deadline: Date.now() + timeoutMs },
      (error, response) => {
        if (error !== null) {
          resolve({
            ok: false,
            error,
            announced: announcedBuild(error.metadata),
          });
        } else {
          resolve({ ok: true, reply: response, announced });
        }
      },
    );
    call.on("metadata", (md) => {
      announced = announcedBuild(md);
    });
  });
}

function unsupported(message: string, daemonBuild?: string): AtuinDaemonError {
  return new AtuinDaemonError("daemon.unsupported", message, {
    ...(daemonBuild !== undefined ? { daemonBuild } : {}),
  });
}

/** Whether a `StatusReply` decode has the expected scalar shape. */
function decodeStatusReply(
  value: unknown,
): { healthy: boolean; version: string; pid: number } | undefined {
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }
  const healthy = record["healthy"];
  const version = record["version"];
  const pid = record["pid"];
  if (
    typeof healthy !== "boolean" ||
    typeof version !== "string" ||
    version === "" ||
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid < 0
  ) {
    return undefined;
  }
  return { healthy, version, pid };
}

/**
 * Finish verification once the daemon's build string is known: re-call
 * `Status` echoing the verified build and cross-check the reply. Throws
 * `AtuinDaemonError` (`daemon.unsupported` / `daemon.unreachable` /
 * `daemon.not-running`) on any failure.
 */
async function confirmDaemonBuild(
  wire: DaemonWireClients,
  transport: DaemonTransport,
  buildRaw: string,
  timeoutMs: number,
): Promise<DaemonVerifiedInfo> {
  const build = parseDaemonBuild(buildRaw);
  if (build === undefined || !isSupportedDaemonBuild(build)) {
    throw unsupported(
      `daemon build ${JSON.stringify(buildRaw)} is outside the pinned 18.30.x line`,
      buildRaw,
    );
  }

  const metadata = new Metadata();
  metadata.add(DAEMON_BUILD_HEADER, buildRaw);
  const attempt = await callStatus(wire, metadata, timeoutMs);

  if (!attempt.ok) {
    const error = attempt.error as ServiceError;
    // A second refusal means the daemon changed mid-handshake.
    if (
      error.code === grpcStatus.FAILED_PRECONDITION &&
      attempt.announced?.kind === "one"
    ) {
      throw unsupported(
        `daemon build changed during verification (now ${attempt.announced.value})`,
        attempt.announced.value,
      );
    }
    throw handshakeError(error);
  }

  // The strict version layer stamps every response; require the stamp to
  // match the build we verified — anything less is unverifiable.
  const stamped = attempt.announced;
  if (stamped?.kind !== "one" || stamped.value !== buildRaw) {
    throw unsupported(
      "daemon did not stamp its verified build on the Status reply",
      buildRaw,
    );
  }

  const reply = decodeStatusReply(attempt.reply);
  if (reply === undefined) {
    throw unsupported("daemon Status reply is malformed", buildRaw);
  }
  if (reply.version !== build.version) {
    throw unsupported(
      `daemon Status version ${JSON.stringify(reply.version)} does not match build ${JSON.stringify(build.version)}`,
      buildRaw,
    );
  }

  return {
    build: buildRaw,
    version: reply.version,
    healthy: reply.healthy,
    pid: reply.pid,
    transport,
  };
}

/** Map a failed verification `Status` call to a probe error. */
function handshakeError(error: ServiceError): AtuinDaemonError {
  const announced = announcedBuild(error.metadata);
  if (announced.kind === "one") {
    const build = parseDaemonBuild(announced.value);
    if (build === undefined || !isSupportedDaemonBuild(build)) {
      return unsupported(
        `daemon build ${JSON.stringify(announced.value)} is outside the pinned 18.30.x line`,
        announced.value,
      );
    }
    // Supported build announced on a non-FAILED_PRECONDITION error — the
    // call itself failed; report unreachable rather than verified.
    return new AtuinDaemonError(
      "daemon.unreachable",
      `daemon at verified build ${announced.value} failed Status: ${error.details || `code ${error.code}`}`,
      { grpcCode: error.code, daemonBuild: announced.value, cause: error },
    );
  }
  if (announced.kind === "many") {
    return unsupported("daemon announced multiple x-atuin-build values");
  }
  if (
    error.code === grpcStatus.UNAVAILABLE &&
    isConnectFailure(error.details)
  ) {
    return new AtuinDaemonError(
      "daemon.not-running",
      `no daemon is listening: ${error.details}`,
      { grpcCode: error.code, cause: error },
    );
  }
  if (error.code === grpcStatus.UNIMPLEMENTED) {
    return unsupported(
      "service does not implement history.History (not an Atuin daemon)",
    );
  }
  return new AtuinDaemonError(
    "daemon.unreachable",
    `could not verify daemon: ${error.details || `code ${error.code}`}`,
    { grpcCode: error.code, cause: error },
  );
}

/** Connect-level failures mean nothing is listening at the address. */
function isConnectFailure(details: string): boolean {
  return (
    details.includes("ECONNREFUSED") ||
    details.includes("ENOENT") ||
    details.includes("ENOTSOCK") ||
    details.includes("EACCES")
  );
}

/**
 * Run the verification handshake against wire clients for `transport`.
 * Throws `AtuinDaemonError`; on success returns the verified daemon info.
 */
export async function verifyDaemonWire(
  wire: DaemonWireClients,
  transport: DaemonTransport,
  options: { handshakeTimeoutMs: number },
): Promise<DaemonVerifiedInfo> {
  const timeoutMs = options.handshakeTimeoutMs;

  // Probe without a build claim: a versioned daemon refuses and stamps its
  // build; anything else fails or answers unstamped.
  const probe = await callStatus(wire, new Metadata(), timeoutMs);

  if (probe.ok) {
    if (probe.announced?.kind === "many") {
      throw unsupported("daemon announced multiple x-atuin-build values");
    }
    if (probe.announced?.kind === "one") {
      // A daemon that lets Status through still stamps its build — verify
      // it through the same path as a refusal.
      return confirmDaemonBuild(
        wire,
        transport,
        probe.announced.value,
        timeoutMs,
      );
    }
    throw unsupported(
      "daemon answered Status without announcing a build (pre-build-exchange daemon or non-Atuin service)",
    );
  }

  const error = probe.error as ServiceError;
  const announced = probe.announced;

  if (announced?.kind === "one") {
    const build = parseDaemonBuild(announced.value);
    if (build === undefined) {
      throw unsupported(
        `daemon announced a malformed build ${JSON.stringify(announced.value)}`,
        announced.value,
      );
    }
    if (!isSupportedDaemonBuild(build)) {
      throw unsupported(
        `daemon build ${JSON.stringify(announced.value)} is outside the pinned 18.30.x line`,
        announced.value,
      );
    }
    if (error.code !== grpcStatus.FAILED_PRECONDITION) {
      // A supported build announced on a non-refusal error means the call
      // itself failed — nothing was verified.
      throw handshakeError(error);
    }
    return confirmDaemonBuild(wire, transport, announced.value, timeoutMs);
  }

  if (announced?.kind === "many") {
    throw unsupported("daemon announced multiple x-atuin-build values");
  }

  // No build announced: classify the failure.
  if (
    error.code === grpcStatus.UNAVAILABLE &&
    isConnectFailure(error.details)
  ) {
    throw new AtuinDaemonError(
      "daemon.not-running",
      `no daemon is listening: ${error.details}`,
      { grpcCode: error.code, cause: error },
    );
  }
  if (error.code === grpcStatus.UNIMPLEMENTED) {
    throw unsupported(
      "service does not implement history.History (not an Atuin daemon)",
    );
  }
  throw new AtuinDaemonError(
    "daemon.unreachable",
    `could not verify daemon: ${error.details || `code ${error.code}`}`,
    { grpcCode: error.code, cause: error },
  );
}

// ---------------------------------------------------------------------------
// Verified session
// ---------------------------------------------------------------------------

export interface DaemonSessionOptions {
  /** Per-call deadline in milliseconds (default applied by the factory). */
  callTimeoutMs: number;
}

export function createDaemonSession(
  wire: DaemonWireClients,
  info: DaemonVerifiedInfo,
  options: DaemonSessionOptions,
): DaemonSession {
  const buildMetadata = (): Metadata => {
    const metadata = new Metadata();
    metadata.add(DAEMON_BUILD_HEADER, info.build);
    return metadata;
  };
  const deadline = (): CallOptions => ({
    deadline: Date.now() + options.callTimeoutMs,
  });

  function unary<T>(method: DaemonUnaryMethod, request: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      method(request, buildMetadata(), deadline(), (error, response) => {
        if (error !== null) {
          reject(rpcError(error));
        } else {
          resolve(response as T);
        }
      });
    });
  }

  return {
    info,

    status(): Promise<DaemonStatusInfo> {
      return unary<unknown>(wire.status, {}).then((reply) => {
        const decoded = decodeStatusReply(reply);
        if (decoded === undefined) {
          throw new AtuinDaemonError(
            "daemon.rpc",
            "daemon Status reply is malformed",
          );
        }
        return decoded;
      });
    },

    async startHistory(input) {
      const timestampNs =
        typeof input.timestampNs === "bigint"
          ? input.timestampNs.toString()
          : input.timestampNs;
      if (typeof timestampNs !== "string" || !/^-?\d+$/.test(timestampNs)) {
        throw invalidInput(
          `timestampNs must be an integer string, got ${JSON.stringify(input.timestampNs)}`,
        );
      }
      const request: Record<string, unknown> = {
        timestamp: timestampNs,
        command: input.command,
        cwd: input.cwd,
        session: input.session,
        hostname: input.hostname,
        author: input.author,
        intent: input.intent ?? "",
        shell: input.shell ?? "",
      };
      if (input.authorKind !== undefined) {
        request["author_kind"] =
          input.authorKind === "agent"
            ? "AUTHOR_KIND_AGENT"
            : "AUTHOR_KIND_USER";
      }
      if (input.secretsFilter !== undefined) {
        request["secrets_filter"] = input.secretsFilter;
      }
      if (input.stripTrailingWhitespace !== undefined) {
        request["strip_trailing_whitespace"] = input.stripTrailingWhitespace;
      }
      const reply = await unary<unknown>(wire.startHistory, request);
      const record = asRecord(reply);
      const id = idFromReply(record?.["id"]);
      return id !== undefined ? { id } : {};
    },

    async endHistory(id, exit, durationNs) {
      const request: Record<string, unknown> = {
        id: historyIdWire(id),
        exit: String(exit),
      };
      if (durationNs !== undefined) {
        if (durationNs < 0n) {
          throw invalidInput("durationNs must be non-negative");
        }
        const seconds = durationNs / 1_000_000_000n;
        const nanos = Number(durationNs % 1_000_000_000n);
        request["duration"] = { seconds: seconds.toString(), nanos };
      }
      const reply = await unary<unknown>(wire.endHistory, request);
      const record = asRecord(reply);
      const recordId = idFromReply(record?.["record_id"]);
      const recordIdxRaw = record?.["record_idx"];
      const recordIdx =
        typeof recordIdxRaw === "string" && /^\d+$/.test(recordIdxRaw)
          ? Number(recordIdxRaw)
          : 0;
      return {
        ...(recordId !== undefined ? { recordId } : {}),
        recordIdx,
      };
    },

    async cancelHistory(id) {
      await unary<unknown>(wire.cancelHistory, {
        id: historyIdWire(id),
      });
    },

    deleteHistory(ids) {
      if (ids.length === 0) {
        return Promise.resolve(0);
      }
      const chunks: { uuid: { value: Uint8Array } }[][] = [];
      for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) {
        chunks.push(
          ids.slice(i, i + DELETE_CHUNK_SIZE).map((id) => historyIdWire(id)),
        );
      }
      return new Promise((resolve, reject) => {
        const stream = wire.deleteHistory(
          buildMetadata(),
          deadline(),
          (error, response) => {
            if (error !== null) {
              reject(rpcError(error));
              return;
            }
            const record = asRecord(response);
            const deleted = record?.["deleted"];
            resolve(
              typeof deleted === "string" && /^\d+$/.test(deleted)
                ? Number(deleted)
                : 0,
            );
          },
        );
        for (const chunk of chunks) {
          stream.write({ ids: chunk });
        }
        stream.end();
      });
    },

    async loggedIn() {
      await unary<unknown>(wire.loggedIn, {});
    },

    async rebuildIndex() {
      await unary<unknown>(wire.rebuildIndex, {});
    },

    close() {
      wire.close();
    },
  };
}

// ---------------------------------------------------------------------------
// grpc-js wire factory
// ---------------------------------------------------------------------------

interface GeneratedServiceClient {
  close(): void;
  [method: string]: unknown;
}

function grpcUnaryMethod(
  client: GeneratedServiceClient,
  name: string,
): DaemonUnaryMethod {
  const method = client[name];
  if (typeof method !== "function") {
    throw new Error(`generated client is missing method ${name}`);
  }
  // Generated methods call `this.makeUnaryRequest`; bind to the client.
  return (method as DaemonUnaryMethod).bind(client) as DaemonUnaryMethod;
}

/**
 * Production wire factory: loads the vendored protos, opens one grpc-js
 * client per service (`history.History`, `search.Search`) to the located
 * transport.
 */
export function createGrpcWireFactory(): DaemonWireFactory {
  return async (transport) => {
    const definition = await loadDaemonProtos();
    const pkg = loadPackageDefinition(definition) as Record<
      string,
      Record<string, unknown>
    >;
    const historyCtor = pkg["history"]?.["History"];
    const searchCtor = pkg["search"]?.["Search"];
    if (typeof historyCtor !== "function" || typeof searchCtor !== "function") {
      throw new Error("vendored daemon protos did not define the services");
    }
    const target =
      transport.kind === "unix"
        ? `unix://${transport.path}`
        : `${transport.host}:${transport.port}`;
    const creds: ChannelCredentials = credentials.createInsecure();
    const history = new (
      historyCtor as new (
        address: string,
        creds: ChannelCredentials,
      ) => GeneratedServiceClient
    )(target, creds);
    const search = new (
      searchCtor as new (
        address: string,
        creds: ChannelCredentials,
      ) => GeneratedServiceClient
    )(target, creds);

    const deleteMethod = history["deleteHistory"];
    if (typeof deleteMethod !== "function") {
      history.close();
      search.close();
      throw new Error("generated client is missing method deleteHistory");
    }

    return {
      status: grpcUnaryMethod(history, "status"),
      startHistory: grpcUnaryMethod(history, "startHistory"),
      endHistory: grpcUnaryMethod(history, "endHistory"),
      cancelHistory: grpcUnaryMethod(history, "cancelHistory"),
      deleteHistory: (deleteMethod as DaemonClientStreamingMethod).bind(
        history,
      ) as DaemonClientStreamingMethod,
      loggedIn: grpcUnaryMethod(history, "loggedIn"),
      rebuildIndex: grpcUnaryMethod(search, "rebuildIndex"),
      close() {
        history.close();
        search.close();
      },
    };
  };
}
