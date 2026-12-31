/**
 * Loading of the vendored Atuin daemon protobuf definitions.
 *
 * The `.proto` files under `vendor/atuin/v18.30.0/` are data files pinned
 * to upstream tag `v18.30.0` (see `vendor/atuin/PIN.md`); they are loaded
 * at runtime by `@grpc/proto-loader`, never compiled into this package.
 *
 * `longs: String` is deliberate: `StartHistoryRequest.timestamp` is an i64
 * of unix *nanoseconds* (~1.7e18), which exceeds `Number.MAX_SAFE_INTEGER`.
 * String longs keep the value exact across the wire; every 64-bit field is
 * converted at the boundary in `client.ts`.
 */

import { load, type PackageDefinition } from "@grpc/proto-loader";
import { fileURLToPath } from "node:url";

const PROTO_DIR = fileURLToPath(
  new URL(
    "../../vendor/atuin/v18.30.0/crates/atuin-daemon/proto/",
    import.meta.url,
  ),
);

/** Proto files loaded together; `common.proto` resolves via import. */
const PROTO_FILES = ["history.proto", "search.proto"] as const;

let cached: Promise<PackageDefinition> | undefined;

/**
 * Load (and cache) the daemon proto definitions. The loader parses the
 * files on first call; the promise is shared so concurrent probes don't
 * re-parse.
 */
export function loadDaemonProtos(): Promise<PackageDefinition> {
  cached ??= load(
    PROTO_FILES.map((name) => `${PROTO_DIR}${name}`),
    {
      // Field names stay snake_case as written in the .proto files.
      keepCase: true,
      // 64-bit ints as decimal strings — exact for nanosecond timestamps.
      longs: String,
      // Enum fields decode/encode as their proto names (e.g. AUTHOR_KIND_AGENT).
      enums: String,
      // Scalar fields materialize their proto3 defaults on decode (e.g.
      // `healthy: false`, `record_idx: "0"`); message fields like
      // `StartHistoryReply.id` still stay absent when unset, which the
      // filtered-command case depends on.
      defaults: true,
    },
  );
  return cached;
}
