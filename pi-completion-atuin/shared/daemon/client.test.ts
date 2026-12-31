import { describe, expect, it } from "vitest";
import {
  Metadata,
  status as grpcStatus,
  type CallOptions,
  type ClientUnaryCall,
  type ClientWritableStream,
  type ServiceError,
} from "@grpc/grpc-js";

import { startMockDaemon } from "../../test/mock-atuin-daemon";
import {
  createDaemonSession,
  createGrpcWireFactory,
  DAEMON_BUILD_HEADER,
  verifyDaemonWire,
  type DaemonSession,
  type DaemonStartHistoryInput,
  type DaemonUnaryCallback,
  type DaemonUnaryMethod,
  type DaemonWireClients,
} from "./client";
import { AtuinDaemonError } from "./errors";
import type { DaemonTransport } from "./target";

const TRANSPORT: DaemonTransport = {
  kind: "tcp",
  host: "127.0.0.1",
  port: 1,
};
const OPTS = { handshakeTimeoutMs: 1_000 };
const SESSION_OPTS = { callTimeoutMs: 1_000 };

const VERIFIED_INFO = {
  build: "18.30.0+abc123",
  version: "18.30.0",
  healthy: true,
  pid: 42,
  transport: TRANSPORT,
};

// ---------------------------------------------------------------------------
// Fake wire clients
// ---------------------------------------------------------------------------

type UnaryOutcome = {
  error?: ServiceError;
  response?: unknown;
  initialMetadata?: Metadata;
};

type UnaryHandler = (
  request: unknown,
  metadata: Metadata,
) => UnaryOutcome | Promise<UnaryOutcome>;

interface RecordedCall {
  method: string;
  request: unknown;
  metadata: Metadata;
  options: CallOptions;
}

function fakeCallObject(): {
  call: ClientUnaryCall;
  emitMetadata: (md: Metadata) => void;
} {
  const listeners = new Map<string, Array<(value: unknown) => void>>();
  const call = {
    on(event: string, listener: (value: unknown) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return call;
    },
    cancel() {
      // Fake calls are never cancelled in these tests.
    },
  };
  return {
    call: call as unknown as ClientUnaryCall,
    emitMetadata: (md) => {
      for (const listener of listeners.get("metadata") ?? []) {
        listener(md);
      }
    },
  };
}

function fakeUnary(
  handler: UnaryHandler,
  method: string,
  calls: RecordedCall[],
) {
  const fn: DaemonUnaryMethod = (request, metadata, options, callback) => {
    calls.push({ method, request, metadata, options });
    const { call, emitMetadata } = fakeCallObject();
    void Promise.resolve()
      .then(() => handler(request, metadata))
      .then((outcome) => {
        if (outcome.initialMetadata !== undefined) {
          emitMetadata(outcome.initialMetadata);
        }
        if (outcome.error !== undefined) {
          callback(outcome.error);
        } else {
          callback(null, outcome.response);
        }
      });
    return call;
  };
  return fn;
}

function fakeDeleteHistory(
  handler: (chunks: unknown[], metadata: Metadata) => UnaryOutcome,
  calls: RecordedCall[],
) {
  const fn = (
    metadata: Metadata,
    options: CallOptions,
    callback: DaemonUnaryCallback,
  ): ClientWritableStream<unknown> => {
    calls.push({
      method: "deleteHistory",
      request: undefined,
      metadata,
      options,
    });
    const chunks: unknown[] = [];
    const stream = {
      write(chunk: unknown) {
        chunks.push(chunk);
        return true;
      },
      end() {
        queueMicrotask(() => {
          const outcome = handler(chunks, metadata);
          if (outcome.error !== undefined) {
            callback(outcome.error);
          } else {
            callback(null, outcome.response);
          }
        });
      },
      on() {
        return stream;
      },
      cancel() {
        // Fake streams are never cancelled in these tests.
      },
    };
    return stream as unknown as ClientWritableStream<unknown>;
  };
  return fn;
}

interface FakeWireHandlers {
  status?: UnaryHandler;
  startHistory?: UnaryHandler;
  endHistory?: UnaryHandler;
  cancelHistory?: UnaryHandler;
  loggedIn?: UnaryHandler;
  rebuildIndex?: UnaryHandler;
  deleteHistory?: (chunks: unknown[], metadata: Metadata) => UnaryOutcome;
}

function makeWire(handlers: FakeWireHandlers): {
  wire: DaemonWireClients;
  calls: RecordedCall[];
  isClosed: () => boolean;
} {
  const calls: RecordedCall[] = [];
  let closed = false;
  const ok = (): UnaryOutcome => ({ response: {} });
  const okStatus = (): UnaryOutcome => ({ response: statusReply() });
  const wire: DaemonWireClients = {
    status: fakeUnary(handlers.status ?? okStatus, "status", calls),
    startHistory: fakeUnary(handlers.startHistory ?? ok, "startHistory", calls),
    endHistory: fakeUnary(handlers.endHistory ?? ok, "endHistory", calls),
    cancelHistory: fakeUnary(
      handlers.cancelHistory ?? ok,
      "cancelHistory",
      calls,
    ),
    deleteHistory: fakeDeleteHistory(
      handlers.deleteHistory ?? (() => ({ response: { deleted: "0" } })),
      calls,
    ),
    loggedIn: fakeUnary(handlers.loggedIn ?? ok, "loggedIn", calls),
    rebuildIndex: fakeUnary(handlers.rebuildIndex ?? ok, "rebuildIndex", calls),
    close() {
      closed = true;
    },
  };
  return { wire, calls, isClosed: () => closed };
}

function svcError(code: number, details: string, build?: string): ServiceError {
  const metadata = new Metadata();
  if (build !== undefined) {
    metadata.add(DAEMON_BUILD_HEADER, build);
  }
  return Object.assign(new Error(details), {
    code,
    details,
    metadata,
  }) as ServiceError;
}

function stampedMetadata(build: string): Metadata {
  const md = new Metadata();
  md.add(DAEMON_BUILD_HEADER, build);
  return md;
}

function statusReply(healthy = true, version = "18.30.0", pid = 42) {
  return { healthy, version, pid };
}

/**
 * A `Status` handler mimicking `StrictVersionService`: refuses any request
 * whose `x-atuin-build` does not exactly match `daemonBuild`, stamping the
 * refusal; passes matching requests through with a stamped reply.
 */
function gatedStatus(
  daemonBuild: string,
  reply: unknown = statusReply(),
): UnaryHandler {
  return (_request, metadata) => {
    const theirs = metadata.get(DAEMON_BUILD_HEADER);
    const theirsValue = theirs[0];
    if (typeof theirsValue === "string" && theirsValue === daemonBuild) {
      return {
        response: reply,
        initialMetadata: stampedMetadata(daemonBuild),
      };
    }
    const message =
      theirsValue === undefined
        ? `daemon is build ${daemonBuild}, client sent no build`
        : `daemon is build ${daemonBuild}, client is build ${String(theirsValue)}`;
    return {
      error: svcError(grpcStatus.FAILED_PRECONDITION, message, daemonBuild),
    };
  };
}

function expectDaemonError(
  promise: Promise<unknown>,
  code: string,
): Promise<AtuinDaemonError> {
  return promise.then(
    () => {
      throw new Error(`expected ${code}, resolved instead`);
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(AtuinDaemonError);
      expect((error as AtuinDaemonError).code).toBe(code);
      return error as AtuinDaemonError;
    },
  );
}

// ---------------------------------------------------------------------------
// verifyDaemonWire — unit tests against the fake wire
// ---------------------------------------------------------------------------

describe("verifyDaemonWire", () => {
  it("verifies a pinned daemon via the refusal handshake", async () => {
    const { wire, calls } = makeWire({
      status: gatedStatus("18.30.0+abc123"),
    });
    const info = await verifyDaemonWire(wire, TRANSPORT, OPTS);
    expect(info.build).toBe("18.30.0+abc123");
    expect(info.version).toBe("18.30.0");
    expect(info.healthy).toBe(true);
    expect(info.pid).toBe(42);
    expect(info.transport).toBe(TRANSPORT);
    // Two Status calls: probe without build, confirm with echoed build.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.metadata.get(DAEMON_BUILD_HEADER)).toHaveLength(0);
    expect(calls[1]?.metadata.get(DAEMON_BUILD_HEADER)).toEqual([
      "18.30.0+abc123",
    ]);
  });

  it("accepts a bare release build string", async () => {
    const { wire } = makeWire({ status: gatedStatus("18.30.0") });
    const info = await verifyDaemonWire(wire, TRANSPORT, OPTS);
    expect(info.build).toBe("18.30.0");
  });

  it("verifies a daemon that lets Status through but still stamps", async () => {
    const { wire, calls } = makeWire({
      status: (_request, metadata) => {
        const theirs = metadata.get(DAEMON_BUILD_HEADER);
        if (theirs[0] === "18.30.0+abc123") {
          return {
            response: statusReply(),
            initialMetadata: stampedMetadata("18.30.0+abc123"),
          };
        }
        return {
          response: statusReply(),
          initialMetadata: stampedMetadata("18.30.0+abc123"),
        };
      },
    });
    const info = await verifyDaemonWire(wire, TRANSPORT, OPTS);
    expect(info.build).toBe("18.30.0+abc123");
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects a daemon outside the pinned 18.30.x line", async () => {
    const { wire } = makeWire({ status: gatedStatus("18.31.0+abc") });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });

  it("rejects a malformed announced build", async () => {
    const { wire } = makeWire({
      status: () => ({
        error: svcError(
          grpcStatus.FAILED_PRECONDITION,
          "refused",
          "not-a-version",
        ),
      }),
    });
    const error = await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
    expect(error.daemonBuild).toBe("not-a-version");
  });

  it("rejects a Status answer with no build stamp (pre-exchange daemon)", async () => {
    const { wire } = makeWire({
      status: () => ({ response: statusReply() }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });

  it("rejects multiple announced build values", async () => {
    const metadata = new Metadata();
    metadata.add(DAEMON_BUILD_HEADER, "18.30.0+a");
    metadata.add(DAEMON_BUILD_HEADER, "18.30.0+b");
    const { wire } = makeWire({
      status: () => ({
        error: Object.assign(new Error("refused"), {
          code: grpcStatus.FAILED_PRECONDITION,
          details: "refused",
          metadata,
        }) as ServiceError,
      }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });

  it("maps a refused connect to not-running", async () => {
    const { wire } = makeWire({
      status: () => ({
        error: svcError(
          grpcStatus.UNAVAILABLE,
          "No connection established. Last error: Error: connect ECONNREFUSED 127.0.0.1:1",
        ),
      }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.not-running",
    );
  });

  it("maps a missing unix socket to not-running", async () => {
    const { wire } = makeWire({
      status: () => ({
        error: svcError(
          grpcStatus.UNAVAILABLE,
          "No connection established. Last error: Error: connect ENOENT /tmp/atuin-1/atuin.sock",
        ),
      }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.not-running",
    );
  });

  it("maps other UNAVAILABLE failures to unreachable", async () => {
    const { wire } = makeWire({
      status: () => ({
        error: svcError(
          grpcStatus.UNAVAILABLE,
          "No connection established. Last error: Error: connect ETIMEDOUT",
        ),
      }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unreachable",
    );
  });

  it("maps UNIMPLEMENTED to unsupported (not an Atuin daemon)", async () => {
    const { wire } = makeWire({
      status: () => ({
        error: svcError(grpcStatus.UNIMPLEMENTED, "method not found"),
      }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });

  it("maps DEADLINE_EXCEEDED to unreachable", async () => {
    const { wire } = makeWire({
      status: () => ({
        error: svcError(grpcStatus.DEADLINE_EXCEEDED, "Deadline exceeded"),
      }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unreachable",
    );
  });

  it("rejects when the confirm reply lacks the build stamp", async () => {
    const { wire } = makeWire({
      status: (_request, metadata) => {
        const theirs = metadata.get(DAEMON_BUILD_HEADER);
        if (theirs[0] === undefined) {
          return {
            error: svcError(
              grpcStatus.FAILED_PRECONDITION,
              "refused",
              "18.30.0+abc123",
            ),
          };
        }
        // Confirm call answers but forgets to stamp.
        return { response: statusReply() };
      },
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });

  it("rejects when StatusReply.version disagrees with the build", async () => {
    const { wire } = makeWire({
      status: gatedStatus("18.30.0+abc123", statusReply(true, "18.30.1", 42)),
    });
    const error = await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
    expect(error.message).toContain("18.30.1");
  });

  it("rejects a malformed StatusReply", async () => {
    const { wire } = makeWire({
      status: gatedStatus("18.30.0+abc123", { healthy: "yes" }),
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });

  it("rejects when the daemon changes build mid-handshake", async () => {
    let call = 0;
    const { wire } = makeWire({
      status: (_request, metadata) => {
        call += 1;
        const theirs = metadata.get(DAEMON_BUILD_HEADER);
        if (call === 1) {
          return {
            error: svcError(
              grpcStatus.FAILED_PRECONDITION,
              "refused",
              "18.30.0+old",
            ),
          };
        }
        if (theirs[0] === "18.30.0+new") {
          return {
            error: svcError(
              grpcStatus.FAILED_PRECONDITION,
              "daemon is build 18.30.0+new, client is build 18.30.0+old",
              "18.30.0+new",
            ),
          };
        }
        return {
          error: svcError(
            grpcStatus.FAILED_PRECONDITION,
            "refused",
            "18.30.0+new",
          ),
        };
      },
    });
    await expectDaemonError(
      verifyDaemonWire(wire, TRANSPORT, OPTS),
      "daemon.unsupported",
    );
  });
});

// ---------------------------------------------------------------------------
// createDaemonSession — unit tests against the fake wire
// ---------------------------------------------------------------------------

function sessionWith(handlers: FakeWireHandlers): {
  session: DaemonSession;
  calls: RecordedCall[];
} {
  const { wire, calls } = makeWire(handlers);
  return {
    session: createDaemonSession(wire, VERIFIED_INFO, SESSION_OPTS),
    calls,
  };
}

const START_INPUT: DaemonStartHistoryInput = {
  timestampNs: 1_770_000_000_123_456_789n,
  command: "git status",
  cwd: "/repo",
  session: "sess-1",
  hostname: "host-1:user",
  author: "alice",
  authorKind: "agent",
  secretsFilter: true,
};

describe("createDaemonSession", () => {
  it("stamps every call with the verified build", async () => {
    const { session, calls } = sessionWith({});
    await session.status();
    await session.loggedIn();
    await session.rebuildIndex();
    expect(calls.length).toBe(3);
    for (const call of calls) {
      expect(call.metadata.get(DAEMON_BUILD_HEADER)).toEqual([
        "18.30.0+abc123",
      ]);
    }
  });

  it("startHistory encodes the upstream request shape exactly", async () => {
    const { session, calls } = sessionWith({
      startHistory: () => ({
        response: {
          id: { uuid: { value: new Uint8Array(16).fill(9) } },
        },
      }),
    });
    const reply = await session.startHistory(START_INPUT);
    expect(reply.id).toBe("09090909-0909-0909-0909-090909090909");
    const request = calls[0]?.request as Record<string, unknown>;
    expect(request["timestamp"]).toBe("1770000000123456789");
    expect(request["command"]).toBe("git status");
    expect(request["cwd"]).toBe("/repo");
    expect(request["session"]).toBe("sess-1");
    expect(request["hostname"]).toBe("host-1:user");
    expect(request["author"]).toBe("alice");
    expect(request["author_kind"]).toBe("AUTHOR_KIND_AGENT");
    expect(request["secrets_filter"]).toBe(true);
    expect(request).not.toHaveProperty("strip_trailing_whitespace");
    // Upstream sends `unwrap_or_default()` for intent/shell — empty string.
    expect(request["intent"]).toBe("");
    expect(request["shell"]).toBe("");
  });

  it("startHistory omits optional fields and reports filtered commands", async () => {
    const { session, calls } = sessionWith({
      startHistory: () => ({ response: {} }),
    });
    const reply = await session.startHistory({
      timestampNs: "1770000000000000000",
      command: "  filtered",
      cwd: "/repo",
      session: "s",
      hostname: "h",
      author: "a",
    });
    expect(reply).toEqual({});
    const request = calls[0]?.request as Record<string, unknown>;
    expect(request).not.toHaveProperty("author_kind");
    expect(request).not.toHaveProperty("secrets_filter");
    expect(request["intent"]).toBe("");
    expect(request["shell"]).toBe("");
  });

  it("startHistory rejects non-integer timestamps", async () => {
    const { session } = sessionWith({});
    await expect(
      session.startHistory({
        // @ts-expect-error number timestamps are refused (precision)
        timestampNs: 1.7e18,
        command: "x",
        cwd: "/",
        session: "s",
        hostname: "h",
        author: "a",
      }),
    ).rejects.toMatchObject({ code: "daemon.invalid-input" });
    await expect(
      session.startHistory({
        timestampNs: "not-a-number",
        command: "x",
        cwd: "/",
        session: "s",
        hostname: "h",
        author: "a",
      }),
    ).rejects.toMatchObject({ code: "daemon.invalid-input" });
  });

  it("endHistory sends id/exit/duration and decodes the reply", async () => {
    const { session, calls } = sessionWith({
      endHistory: () => ({
        response: {
          record_id: { uuid: { value: new Uint8Array(16).fill(3) } },
          record_idx: "7",
        },
      }),
    });
    const reply = await session.endHistory(
      "00000000-0000-0000-0000-00000000000a",
      0,
      12_500_000_000n,
    );
    expect(reply.recordId).toBe("03030303-0303-0303-0303-030303030303");
    expect(reply.recordIdx).toBe(7);
    const request = calls[0]?.request as Record<string, unknown>;
    expect(request["exit"]).toBe("0");
    expect(request["duration"]).toEqual({ seconds: "12", nanos: 500000000 });
    const id = request["id"] as { uuid: { value: Uint8Array } };
    expect(Array.from(id.uuid.value)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10,
    ]);
  });

  it("endHistory accepts simple-form uuids and omits absent duration", async () => {
    const { session, calls } = sessionWith({});
    await session.endHistory("0000000000000000000000000000000a", -1);
    const request = calls[0]?.request as Record<string, unknown>;
    expect(request).not.toHaveProperty("duration");
    expect(request["exit"]).toBe("-1");
  });

  it("endHistory rejects negative durations and bad uuids", async () => {
    const { session } = sessionWith({});
    await expect(
      session.endHistory("00000000-0000-0000-0000-00000000000a", 0, -1n),
    ).rejects.toMatchObject({ code: "daemon.invalid-input" });
    await expect(session.endHistory("not-a-uuid", 0)).rejects.toMatchObject({
      code: "daemon.invalid-input",
    });
  });

  it("cancelHistory sends the history id", async () => {
    const { session, calls } = sessionWith({});
    await session.cancelHistory("00000000-0000-0000-0000-00000000000b");
    const request = calls[0]?.request as {
      id: { uuid: { value: Uint8Array } };
    };
    expect(request.id.uuid.value[15]).toBe(11);
  });

  it("deleteHistory streams ids in 50k chunks and sums deleted", async () => {
    const ids = Array.from(
      { length: 50_001 },
      (_, i) => `00000000-0000-0000-0000-${i.toString(16).padStart(12, "0")}`,
    );
    const { session, calls } = sessionWith({
      deleteHistory: (chunks) => ({
        response: {
          deleted: String(
            chunks.reduce(
              (n: number, c) => n + (c as { ids: unknown[] }).ids.length,
              0,
            ),
          ),
        },
      }),
    });
    const deleted = await session.deleteHistory(ids);
    expect(deleted).toBe(50_001);
    const streamCalls = calls.filter((c) => c.method === "deleteHistory");
    expect(streamCalls).toHaveLength(1);
    // The fake collected both chunk writes into one stream call.
  });

  it("deleteHistory writes multiple stream messages for large id sets", async () => {
    const writes: number[] = [];
    const { wire, calls } = makeWire({});
    // Replace deleteHistory with a recording stream.
    wire.deleteHistory = (metadata, options, callback) => {
      calls.push({
        method: "deleteHistory",
        request: undefined,
        metadata,
        options,
      });
      const stream = {
        write(chunk: { ids: unknown[] }) {
          writes.push(chunk.ids.length);
          return true;
        },
        end() {
          queueMicrotask(() => callback(null, { deleted: "2" }));
        },
        on() {
          return stream;
        },
        cancel() {
          // Fake streams are never cancelled in these tests.
        },
      };
      return stream as unknown as ClientWritableStream<unknown>;
    };
    const session = createDaemonSession(wire, VERIFIED_INFO, SESSION_OPTS);
    const ids = Array.from(
      { length: 100_002 },
      (_, i) => `00000000-0000-0000-0000-${i.toString(16).padStart(12, "0")}`,
    );
    const deleted = await session.deleteHistory(ids);
    expect(deleted).toBe(2);
    expect(writes).toEqual([50_000, 50_000, 2]);
  });

  it("deleteHistory with no ids does not call the daemon", async () => {
    const { session, calls } = sessionWith({});
    await expect(session.deleteHistory([])).resolves.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("maps wire errors to daemon.rpc with the grpc code", async () => {
    const { session } = sessionWith({
      loggedIn: () => ({
        error: svcError(grpcStatus.INTERNAL, "boom"),
      }),
    });
    const error = await session.loggedIn().then(
      () => {
        throw new Error("expected failure");
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AtuinDaemonError);
    expect((error as AtuinDaemonError).code).toBe("daemon.rpc");
    expect((error as AtuinDaemonError).grpcCode).toBe(grpcStatus.INTERNAL);
  });

  it("status() decodes a fresh StatusReply", async () => {
    const { session } = sessionWith({
      status: () => ({ response: statusReply(false, "18.30.0", 7) }),
    });
    await expect(session.status()).resolves.toEqual({
      healthy: false,
      version: "18.30.0",
      pid: 7,
    });
  });
});

function transportFor(port: number): DaemonTransport {
  return { kind: "tcp", host: "127.0.0.1", port };
}

async function verifyAt(port: number, handshakeTimeoutMs = 2_000) {
  const wireFactory = createGrpcWireFactory();
  const transport = transportFor(port);
  const wire = await wireFactory(transport);
  try {
    const info = await verifyDaemonWire(wire, transport, {
      handshakeTimeoutMs,
    });
    return {
      session: createDaemonSession(wire, info, { callTimeoutMs: 2_000 }),
      wire,
    };
  } catch (error) {
    wire.close();
    throw error;
  }
}

describe("grpc-js integration against a mock daemon", () => {
  it("verifies and serves the full history lifecycle", async () => {
    const daemon = await startMockDaemon({ build: "18.30.0+abc123" });
    try {
      const { session } = await verifyAt(daemon.port);
      expect(session.info.build).toBe("18.30.0+abc123");
      expect(session.info.version).toBe("18.30.0");
      expect(session.info.pid).toBe(4321);

      const started = await session.startHistory({
        timestampNs: 1_770_000_000_123_456_789n,
        command: "git status",
        cwd: "/repo",
        session: "sess",
        hostname: "host:user",
        author: "alice",
        authorKind: "agent",
      });
      expect(started.id).toBe("5a5a5a5a-5a5a-5a5a-5a5a-5a5a5a5a5a5a");

      const filtered = await session.startHistory({
        timestampNs: "1770000000000000000",
        command: "FILTERED",
        cwd: "/repo",
        session: "sess",
        hostname: "host:user",
        author: "alice",
      });
      expect(filtered).toEqual({});

      if (started.id === undefined) {
        throw new Error("expected a history id");
      }
      const ended = await session.endHistory(started.id, 0, 1_500_000_000n);
      expect(ended.recordId).toBe("5a5a5a5a-5a5a-5a5a-5a5a-5a5a5a5a5a5a");
      expect(ended.recordIdx).toBe(7);

      await session.cancelHistory("00000000-0000-0000-0000-000000000001");
      const deleted = await session.deleteHistory([
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ]);
      expect(deleted).toBe(2);
      await session.loggedIn();
      await session.rebuildIndex();

      const status = await session.status();
      expect(status).toEqual({
        healthy: true,
        version: "18.30.0",
        pid: 4321,
      });
      session.close();

      // Every post-verification call carried the verified build header.
      const gated = daemon.requests.filter((r) => r.method !== "Status");
      expect(gated.length).toBeGreaterThanOrEqual(7);
      for (const r of gated) {
        expect(r.buildHeader).toEqual(["18.30.0+abc123"]);
      }
      // StartHistory carried the exact nanosecond timestamp as a string.
      const startReq = daemon.requests.find((r) => r.method === "StartHistory")
        ?.request as Record<string, unknown>;
      expect(startReq["timestamp"]).toBe("1770000000123456789");
      expect(startReq["author_kind"]).toBe("AUTHOR_KIND_AGENT");
      const endReq = daemon.requests.find((r) => r.method === "EndHistory")
        ?.request as Record<string, unknown>;
      expect(endReq["duration"]).toEqual({ seconds: "1", nanos: 500000000 });
      const rebuild = daemon.requests.find((r) => r.service === "search");
      expect(rebuild?.method).toBe("RebuildIndex");
    } finally {
      await daemon.close();
    }
  });

  it("rejects a daemon of an unsupported build end-to-end", async () => {
    const other = await startMockDaemon({ build: "17.0.0+old" });
    try {
      await expect(verifyAt(other.port)).rejects.toMatchObject({
        code: "daemon.unsupported",
      });
    } finally {
      await other.close();
    }
  });

  it("rejects a daemon with no version layer", async () => {
    const plain = await startMockDaemon({});
    try {
      await expect(verifyAt(plain.port)).rejects.toMatchObject({
        code: "daemon.unsupported",
      });
    } finally {
      await plain.close();
    }
  });

  it("maps a closed port to not-running", async () => {
    const probe = await startMockDaemon({ build: "18.30.0+x" });
    const deadPort = probe.port;
    await probe.close();
    await expect(verifyAt(deadPort)).rejects.toMatchObject({
      code: "daemon.not-running",
    });
  });

  it("maps a non-gRPC listener to unreachable via the deadline", async () => {
    const { createServer } = await import("node:net");
    // grpc-js may keep accepted sockets open briefly after the clients
    // close; track them so cleanup can force server.close to complete.
    const sockets = new Set<import("node:net").Socket>();
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("data", () => {
        // Accept-and-discard: the fake peer never sends.
      });
    });
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    const address = listener.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    try {
      await expect(verifyAt(port, 300)).rejects.toMatchObject({
        code: "daemon.unreachable",
      });
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  it("maps a missing Status method to unsupported", async () => {
    const noStatus = await startMockDaemon({
      build: "18.30.0+abc123",
      omitStatus: true,
    });
    try {
      await expect(verifyAt(noStatus.port)).rejects.toMatchObject({
        code: "daemon.unsupported",
      });
    } finally {
      await noStatus.close();
    }
  });
});
