/**
 * The pinned Atuin 18.30.x sqlx migration sets, vendored from
 * `crates/atuin-client/{migrations,meta-migrations,record-migrations}` at
 * tag `v18.30.0`.
 *
 * sqlx records `SHA-384(raw migration file bytes)` in
 * `_sqlx_migrations.checksum` (a BLOB) and the migration version in
 * `_sqlx_migrations.version`. A store is write-compatible only when its
 * applied set matches this pin exactly — versions, checksums, and success
 * flags — which is what lets the direct backend trust the on-disk schema.
 */

import type { AtuinStoreKind } from "./types";

export interface PinnedMigration {
  /** sqlx migration version (the leading timestamp in the file name). */
  version: number;
  /** Lowercase hex SHA-384 of the migration file's raw bytes. */
  checksum: string;
}

export interface PinnedSchema {
  migrations: readonly PinnedMigration[];
  /** Tables that must exist in `sqlite_master` for the store to be usable. */
  tables: readonly string[];
}

const HISTORY_MIGRATIONS: readonly PinnedMigration[] = [
  {
    version: 20210422143411,
    checksum:
      "de046d5bca11549eb2991f9467f06b582d3029c54bea151dfaaf7a65f55a8c78630f3b89992d3ca30d147b0f4290294d",
  },
  {
    version: 20220505083406,
    checksum:
      "554f5db82678149648689ccdcaead3fa6f7c8aec822e8e4bab1d080309c5a1a22f0a04d2b0cc1cc52bb1a59d1b5014ec",
  },
  {
    version: 20220806155627,
    checksum:
      "f0c741a033a036e541b1f4d273248f1a341f096ba369cf5d28fe5f12cd9cbcd8967d5b6f312b942fe4c206bd332429ec",
  },
  {
    version: 20230315220114,
    checksum:
      "c6871daf29c4a47c3c43952bba53a0c1718cb9b1919185932948e04f605db1d1746079989173f26b732070713c5468f1",
  },
  {
    version: 20230319185725,
    checksum:
      "5cf1d54350c731c5765af8250e1b5f16dc105637a951dbd7effd5c23d3695e8c3d9442fa4375234784d7d3d8c7689d93",
  },
  {
    version: 20260224000100,
    checksum:
      "6af518b6ece5b98fd5c90269dcac379dfa67e703b9d4c9a78c4f8e35b401a7e35474282cb15c46cd115d3926236eeab4",
  },
  {
    version: 20260709214605,
    checksum:
      "5376bb3ddc6a9956652bff2b9807b64a83219a4201d1f1e7de9f7760f2507f191856ae5f549a7613253d1284c9a1b988",
  },
  {
    version: 20260723000000,
    checksum:
      "6bc43445bde5d10e5fc67cd65582909252e77aecb824752b6e56244f9c98f8ca6ed0f40e0eb2afcd460f3eab5b3f08cc",
  },
  {
    version: 20260723000001,
    checksum:
      "5502679a723ded41b318956cb1ea770759422be85b6e70d87a0e551683435dcaa4e330fdcaed52e8442e31ae505adbab",
  },
  {
    version: 20260723000002,
    checksum:
      "e371c194b8f4cd5136c0b2d3b3e2f15ec51ea2fc817127027aab01ba74b7ced6c9be50dab36fdacba08ad9a6cc77909a",
  },
  {
    version: 20260723000003,
    checksum:
      "c5c70ac44a0ab942f4ea0ae23a6a998305936951f178cb248467e722ad735cb7846b89f5157e254a546f80e016fb7a65",
  },
  {
    version: 20260818000000,
    checksum:
      "6894b1fd1e7f1a7922be6f93d2b5df3b4ee022ba467ab0af409294f19b64eaeb63234cb9c7bc228877331121f4f05896",
  },
  {
    version: 20261220000000,
    checksum:
      "de90163c82d1826403c04bac19d9da5d57b74de1d2101cd68b9d9d15396ed41df4ddc89fe49fc3fc767e6ba6584219d8",
  },
];

const META_MIGRATIONS: readonly PinnedMigration[] = [
  {
    version: 20260203030924,
    checksum:
      "6ed88f786dbc34b7afb67196a24068f118f11913cb08b2356835712cbf59fb3f77ae0cfce291bff2199d2a0ba8dab770",
  },
];

const RECORD_MIGRATIONS: readonly PinnedMigration[] = [
  {
    version: 20230531212437,
    checksum:
      "91c2f7a06e3fa0d1fac5422501ec807aa41fd08477ed769a3910489c168e4e7c2e5196f5079beec43b7c011b90a3f157",
  },
  {
    version: 20231127090831,
    checksum:
      "adb23757bc4529e0a4c33b976213b18ac495c6f4c04a76fd7b7f893e1f8be4f354691ee436c87aabdf21eced53c8c461",
  },
  {
    version: 20260723000000,
    checksum:
      "00dcab50726419c11d165f9b67f9f0cacebf2b0c489196e50a5345a21ce4bf5ec4826ae770247843822d11e211c8beca",
  },
];

export const PINNED_SCHEMA: Record<AtuinStoreKind, PinnedSchema> = {
  history: {
    migrations: HISTORY_MIGRATIONS,
    tables: ["history"],
  },
  records: {
    migrations: RECORD_MIGRATIONS,
    tables: ["records", "store"],
  },
  meta: {
    migrations: META_MIGRATIONS,
    tables: ["meta"],
  },
};

/** The newest pinned migration version for a store. */
export function latestPinnedVersion(kind: AtuinStoreKind): number {
  return PINNED_SCHEMA[kind].migrations.reduce(
    (max, migration) => Math.max(max, migration.version),
    0,
  );
}
