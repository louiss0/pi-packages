# Release evidence — `pi-completion-atuin`

Release gate for spec #46 (issue #70). Everything below is pinned to Atuin
**18.30.x** — verified against `atuin`/`atuin-server` **v18.30.0**
(`eff017fa79ae484acadacd3ef9ce9875432e4f97`), the same ref vendored under
`vendor/atuin/v18.30.0/` and `fixtures/`.

## How to reproduce

Hermetic suite (no binaries needed — the interop file self-skips):

```sh
pnpm nx run pi-completion-atuin:test
```

Real-CLI interop suite — download `atuin` and `atuin-server` from
<https://github.com/atuinsh/atuin/releases/tag/v18.30.0> (keep them outside
the repo), then:

```sh
cd pi-completion-atuin
ATUIN_BIN=/path/to/atuin ATUIN_SERVER_BIN=/path/to/atuin-server \
  pnpm exec vitest run --config vitest.config.ts test/real-cli-interop.test.ts
```

Cross-platform: the **Atuin interop** workflow
(`.github/workflows/atuin-interop.yml`) downloads the pinned v18.30.0
`atuin`/`atuin-server` binaries for each runner OS and runs exactly this
suite on `ubuntu-latest`, `macos-latest` (arm64), and `windows-latest` on
every pull request and push to `main`. A green run of that workflow is the
cross-platform release evidence for issue #70.

Verification used for this document (Windows 11 x64, Node v26.14.0,
pnpm 11.17.0):

| Binary                        | SHA-256                                                            |
| ----------------------------- | ------------------------------------------------------------------ |
| `atuin.exe` (v18.30.0)        | `a7a1d57d2e25320d960f8d43865f9c0b1ff567cdfcf4655294aa9e01a0abdc02` |
| `atuin-server.exe` (v18.30.0) | `abdba7a2b56e0c7543a303697a5de4b66e38f64501daa50edf4c982dbdbf55c7` |

## Evidence matrix

| Gate item                      | Evidence                                                                                                                                                                                                                                                            | Result                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Official PASETO v4 vectors     | `fixtures/paseto/v4.json` (paseto-standard/test-vectors), `shared/crypto/paseto.test.ts`                                                                                                                                                                            | pass                                        |
| Official PASERK k4 vectors     | `fixtures/paseto/k4.local.json`, `k4.lid.json`, `k4.local-wrap.pie.json`, `shared/crypto/paserk.test.ts`                                                                                                                                                            | pass                                        |
| Golden Atuin encrypted record  | `fixtures/atuin-crypto/golden-record.json` — frozen upstream blob from `decrypts_frozen_record_blob` @ v18.30.0; `shared/crypto/envelope.test.ts`                                                                                                                   | pass                                        |
| Key encodings / keyfile        | `fixtures/atuin-crypto/key-encodings.json`; `shared/crypto/key.test.ts`, `keyfile.test.ts`, `encoding.test.ts`                                                                                                                                                      | pass                                        |
| BIP39 mnemonics                | `@scure/bip39` + English wordlist; covered in `shared/crypto/key.test.ts`                                                                                                                                                                                           | pass                                        |
| Pinned schema / migrations     | `fixtures/atuin-migrations/{history,records,meta}` = upstream sqlx migrations @ v18.30.0; `shared/state/store.test.ts` checksum pins; real-CLI `_sqlx_migrations` rows verified byte-identical to `PINNED_SCHEMA`                                                   | pass                                        |
| Generated secret detectors     | `shared/secrets/detectors.generated.ts` regenerated from `vendor/atuin/v18.30.0` via `pnpm nx run pi-completion-atuin:generate-detectors`; upstream detector tests embedded; `rregex` evaluation; parity suite `shared/secrets/contains.test.ts` + `redact.test.ts` | pass                                        |
| Filter modes                   | `global`, `host`, `session`, `session-preload`, `directory`, `workspace` — `shared/history/filter-mode.test.ts`, `sql.test.ts`, `storage-filter.test.ts`                                                                                                            | pass                                        |
| Sync state machine             | host/tag series, checkpoints/diffs, pages, tombstones, mode restrictions, `extra_headers` same-origin redirect rule — `shared/sync/{service,session,client,wire,duration,lease}.test.ts`                                                                            | pass                                        |
| Packfiles                      | download expansion + upload packing, opaque non-history tags — `shared/packfile/{blob,manifest,pack}.test.ts`, `shared/sync/packfile.test.ts`                                                                                                                       | pass                                        |
| Records store                  | `(host, tag, idx)` unique-index arbitration + retry — `shared/records/store.test.ts`                                                                                                                                                                                | pass                                        |
| Mocked Hub + legacy auth       | `shared/account/{hub-http,hub-login,hub-register,http,login,register,logout,password,remote-verify,key-display,local-records}.test.ts`                                                                                                                              | pass                                        |
| Mocked daemon IPC              | build-verified handshake, `Status`/`StartHistory`/`EndHistory`/`CancelHistory`/`DeleteHistory`/rebuild routing — `shared/daemon/{build,client,service,target}.test.ts`, `test/{mock-atuin-daemon,fake-daemon}.ts`                                                   | pass                                        |
| Real Atuin 18.30.x CLI interop | `test/real-cli-interop.test.ts` — 9 tests against real client + server + daemon (details below); Windows verified locally, all three OSes covered by `atuin-interop.yml` CI                                                                                         | pass (Windows); CI matrix pending first run |
| Recording                      | user `wrapExec` + agent `recordAgentExecution`, record-first `records.db` → plaintext `history.db` — `shared/history/{recorder,agent-recorder,record,writer,materialize,delete}.test.ts`, `extensions/atuin-history.test.ts`                                        | pass                                        |
| Picker + inline completion     | corpus/frecency/fzf search, insertion, `ctrl+a d` deletion — `shared/picker/*`, `shared/completion/*`, `extensions/{history-picker,atuin-history,atuin-completion}.test.ts`                                                                                         | pass                                        |
| First-mutation backup          | `shared/state/backup.test.ts` + real-CLI proof below                                                                                                                                                                                                                | pass                                        |
| Unknown/newer schema refusal   | `shared/state/store.test.ts` + real-CLI proof below                                                                                                                                                                                                                 | pass                                        |
| Platforms                      | see "Platform verification"                                                                                                                                                                                                                                         | partial — see residual risks                |

`backend: "cli"` is an accepted setting; surfaces that cannot operate without
direct `history.db` reads (inline completion, picker) return an explicit
`unavailable` service with a visible detail string — never a silent
degradation.

## Real-CLI interoperability evidence (this ticket)

All state lived under per-test `mkdtemp` `ATUIN_HOME`s; the developer's real
Atuin home was never touched. Observed commands and outcomes:

### Local state — real CLI creates, package reads

- `atuin info` → creates `$ATUIN_HOME/{config.toml,server.toml,data/{meta.db,records.db,history.db,key}}`.
  `inspectAtuinState` reports all three stores `compatible` +
  `writeCompatible`, `auth.state = "none"`, `key.state = "missing"`.
- `atuin history start` / `atuin history end <id> --exit 0 -d <ns>` →
  package `openAtuinHistoryStore().queryEntries(global)` returns the row;
  `key.state` becomes `present` (package decodes the real key file).
- Real CLI's `_sqlx_migrations` contents match the package's pinned
  checksums exactly (13 history / 3 records / 1 meta migrations).

### Local state — package creates, real CLI adopts

- Package `openMetaStore`/`openRecordsStore`/`openHistoryWriteStore` on a
  fresh `ATUIN_HOME` → real `atuin history list` exits 0, `atuin history
  start`/`end` writes a row, `atuin store status` reports the host series —
  no migration, no corruption; package reads the CLI-written row back and
  inspection stays `compatible`.

### First-mutation backup on pre-existing CLI state

- After `atuin info` + `atuin register`, the first package
  `recordFinished` write produced
  `$ATUIN_HOME/data/.pi-completion-atuin-backup/` containing `manifest.json`
  (roles `config`, `history`, `key`, `meta`, `records`), `COMPLETE`, and
  owner-only copies of `key`, `meta.db`, `history.db`, `records.db`,
  `config.toml`. The backed-up `history.db` does **not** contain the
  package-written row — it is a true pre-mutation snapshot.

### Unknown/newer schema — both sides refuse visibly

- Injected an applied `_sqlx_migrations` row unknown to the pinned set into
  all three stores → package write openers throw typed errors
  (`history.incompatible`, `records.incompatible`, `meta.incompatible`),
  read/inspect paths report `incompatible` with `mismatch = "ahead"`, and
  real `atuin history list` exits non-zero with
  "cannot open a database likely updated by a newer version".

### Sync — package ↔ real `atuin-server` ↔ second real CLI

- `atuin-server start --host 127.0.0.1 --port <free>` with
  `ATUIN_DB_URI=sqlite:///…` + `ATUIN_OPEN_REGISTRATION=true` (capabilities
  endpoint returned 200).
- Machine A: `atuin info` + `atuin register -u … -p … -e …` → package
  inspection reports `auth.state = "legacy"`, `loggedIn = true`,
  `key.state = "present"`, all stores compatible.
- Package `manualSync` uploaded package-recorded commands
  (`uploaded ≥ 1`); real `atuin history list --style json` on machine A
  shows them; `atuin store verify` reports the encrypted store verified.
- Machine B (second `ATUIN_HOME`): `atuin login -u … -p … -k <account key>`
  - `atuin sync` → the package-produced command materializes in B's
    `history.db` and appears in B's `atuin history list`.
- Reverse direction: `atuin history start`/`end` + `atuin sync` on B →
  package `manualSync` on A reports `downloaded ≥ 1`,
  `materialized ≥ 1`; the command appears in both the package store and
  `atuin history list` on A.

### Daemon IPC — real `atuin daemon`

- `atuin daemon start` on Windows (TCP transport, dynamic port) →
  `probeDaemonIpc` returns `kind: "verified"` with
  `build = 18.30.0+eff017fa79ae484acadacd3ef9ce9875432e4f97`, version
  `18.30.0`, healthy `Status`, correct pid.
- `StartHistory` → `{id}`; `EndHistory` → `{recordId, recordIdx}`; the
  command `echo daemon-package-write` appears in `atuin history list` and
  in the package's read-only history store.

## Platform verification

| Platform | Status       | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows  | **verified** | Full interop suite above on Windows 11 x64 against real v18.30.0 binaries (SHA-256 pinned above); daemon TCP transport exercised end-to-end. Also runs as the `windows-latest` leg of `atuin-interop.yml`.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Linux    | CI-covered   | `.github/workflows/atuin-interop.yml` (`ubuntu-latest` leg, `x86_64-unknown-linux-musl` binaries) runs `test/real-cli-interop.test.ts` with `ATUIN_BIN`/`ATUIN_SERVER_BIN` on every PR and push to `main`; **the workflow run itself is the release evidence** — treat as pending until a green run exists on the release change. Hermetic suite also runs on `ubuntu-latest` via `ci.yml`; POSIX-only paths (unix-socket daemon transport selection, `0o700`/`0o600` backup/keyfile modes) remain unit-covered via injected-deps tests (`shared/daemon/target.test.ts`, `shared/state/backup.test.ts`, `shared/crypto/keyfile.test.ts`). |
| macOS    | CI-covered   | `.github/workflows/atuin-interop.yml` (`macos-latest` arm64 leg, `aarch64-apple-darwin` binaries) runs the same real-CLI interop suite — the first live exercise of the unix-socket daemon transport and POSIX permission bits against real binaries; **the workflow run itself is the release evidence** — pending until green. Platform-conditional code (unix socket transport, POSIX modes, `open` browser launcher in `shared/account/node-deps.ts`) remains unit-covered via injected deps.                                                                                                                                         |

## Residual risks / explicitly not verified

- **macOS and Linux real-CLI runs** — `.github/workflows/atuin-interop.yml`
  now executes the env-gated suite on `macos-latest`/`ubuntu-latest` (and
  `windows-latest`) against pinned v18.30.0 binaries; until a green run of
  that workflow exists, the unix-socket daemon transport and POSIX
  permission bits remain unproven against live binaries.
- **Hosted Hub (`atuin.sh`) live auth** — Hub browser/token/password/TOTP
  flows are covered by mocked HTTP tests only; the real-server proof above
  covers the self-hosted **legacy** protocol. Hub wire compatibility rests
  on the pinned upstream client port + mocks.
- **`backend: "cli"`** — accepted in settings; dependent surfaces report
  `unavailable` explicitly rather than shelling out (see matrix note).
- **`secrets_filter = false`** opt-out — unit-tested; not exercised against
  the real CLI (the real CLI applies its own filtering on its side
  regardless).
- Real `atuin-server` was run with sqlite `db_uri`; postgres-backed servers
  were not exercised (the sync client speaks the same HTTP API either way,
  but this is untested against a live postgres deployment).
