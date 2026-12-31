/**
 * Test helper: an in-process gRPC mock of the Atuin daemon, faithful to
 * upstream's `StrictVersionService` (`x-atuin-build` request check +
 * response stamping, `FAILED_PRECONDITION` refusals) closely enough for
 * the `shared/daemon` verification handshake and lifecycle RPCs.
 */

import {
  loadPackageDefinition,
  Metadata,
  Server,
  ServerCredentials,
  status as grpcStatus,
  type ServiceDefinition,
  type ServiceError,
} from "@grpc/grpc-js";

import { DAEMON_BUILD_HEADER } from "../shared/daemon/client";
import { loadDaemonProtos } from "../shared/daemon/proto";

export interface MockDaemonOptions {
  /** Daemon build string; `undefined` disables the version gate entirely. */
  build?: string;
  version?: string;
  healthy?: boolean;
  pid?: number;
  /** Omit the Status method (UNIMPLEMENTED). */
  omitStatus?: boolean;
}

export interface RecordedDaemonRequest {
  service: "history" | "search";
  method: string;
  request: unknown;
  buildHeader: string[];
}

export interface MockDaemon {
  port: number;
  requests: RecordedDaemonRequest[];
  close(): Promise<void>;
}

/** Loose server-call shape covering unary and client-streaming handlers. */
interface MockCall {
  request?: unknown;
  metadata: Metadata;
  sendMetadata?: (md: Metadata) => void;
  on: (event: string, listener: (value: unknown) => void) => void;
}

type MockRespond = (error: ServiceError | null, value?: unknown) => void;

const MOCK_UUID = new Uint8Array(16).fill(0x5a);

export async function startMockDaemon(
  options: MockDaemonOptions,
): Promise<MockDaemon> {
  const requests: RecordedDaemonRequest[] = [];
  const daemonBuild = options.build;

  /**
   * Mimic `StrictVersionService`: record the call, refuse any request whose
   * `x-atuin-build` does not exactly match the daemon build (stamping the
   * refusal), and stamp successful responses' initial metadata.
   */
  const gate =
    (
      service: "history" | "search",
      method: string,
      handler: (call: MockCall, respond: MockRespond) => void,
    ) =>
    (call: MockCall, respond: MockRespond) => {
      requests.push({
        service,
        method,
        request: call.request,
        buildHeader: call.metadata.get(DAEMON_BUILD_HEADER) as string[],
      });
      if (daemonBuild === undefined) {
        return handler(call, respond);
      }
      const theirs = call.metadata.get(DAEMON_BUILD_HEADER);
      const theirsValue = theirs[0];
      const pass =
        typeof theirsValue === "string" && theirsValue === daemonBuild;
      const stamp = new Metadata();
      stamp.add(DAEMON_BUILD_HEADER, daemonBuild);
      if (pass) {
        call.sendMetadata?.(stamp);
        return handler(call, respond);
      }
      const message =
        theirsValue === undefined
          ? `daemon is build ${daemonBuild}, client sent no build`
          : `daemon is build ${daemonBuild}, client is build ${String(theirsValue)}`;
      respond(
        Object.assign(new Error(message), {
          code: grpcStatus.FAILED_PRECONDITION,
          details: message,
          metadata: stamp,
        }) as ServiceError,
      );
    };

  const unary = (
    service: "history" | "search",
    method: string,
    reply: unknown | ((call: MockCall) => unknown),
  ) =>
    gate(service, method, (call, respond) => {
      respond(null, typeof reply === "function" ? reply(call) : reply);
    });

  const historyImpl: Record<string, unknown> = {
    StartHistory: unary("history", "StartHistory", (call: MockCall) => {
      const command = (call.request as Record<string, unknown>)["command"];
      return command === "FILTERED"
        ? {}
        : { id: { uuid: { value: MOCK_UUID } } };
    }),
    EndHistory: unary("history", "EndHistory", {
      record_id: { uuid: { value: MOCK_UUID } },
      record_idx: "7",
    }),
    CancelHistory: unary("history", "CancelHistory", {}),
    LoggedIn: unary("history", "LoggedIn", {}),
  };
  if (options.omitStatus !== true) {
    historyImpl["Status"] = unary("history", "Status", {
      healthy: options.healthy ?? true,
      version: options.version ?? "18.30.0",
      pid: options.pid ?? 4321,
    });
  }
  historyImpl["DeleteHistory"] = gate(
    "history",
    "DeleteHistory",
    (call, respond) => {
      // Client-streaming: `call.request` is unset; count streamed ids.
      let total = 0;
      call.on("data", (chunk) => {
        total += (chunk as { ids?: unknown[] }).ids?.length ?? 0;
      });
      call.on("end", () => respond(null, { deleted: String(total) }));
    },
  );

  const definition = await loadDaemonProtos();
  const pkg = loadPackageDefinition(definition) as Record<
    string,
    Record<string, { service: ServiceDefinition }>
  >;
  const historyService = pkg["history"]?.["History"]?.service;
  const searchService = pkg["search"]?.["Search"]?.service;
  if (historyService === undefined || searchService === undefined) {
    throw new Error("vendored daemon protos did not define the services");
  }
  const server = new Server();
  server.addService(historyService, historyImpl as never);
  server.addService(searchService, {
    RebuildIndex: unary("search", "RebuildIndex", {}),
  } as never);

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(
      "127.0.0.1:0",
      ServerCredentials.createInsecure(),
      (error, boundPort) =>
        error === null ? resolve(boundPort) : reject(error),
    );
  });
  server.start();

  return {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.tryShutdown(() => resolve());
      }),
  };
}
