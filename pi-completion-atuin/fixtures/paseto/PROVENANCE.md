# PASETO/PASERK test vector provenance

The JSON files in this directory are vendored verbatim from the official
PASETO test-vector suite:

- Repository: <https://github.com/paseto-standard/test-vectors>
- Path: `PASERK/k4.local-wrap.pie.json`, `PASERK/k4.lid.json`,
  `PASERK/k4.local.json`, `v4.json`
- Commit: `ab6a5cc6cb5ce3a833051e299a9e4e60db426699` (`master` at time of
  vendoring)

`v4.json` is the PASETO protocol vector file; only the `v4.local` entries are
exercised (the `v4.public` signature vectors are out of scope — this package
implements symmetric `v4.local` only, via `paseto-ts`).

The PASERK wrapping/key-id algorithms these vectors exercise are specified in
<https://github.com/paseto-standard/paserk> (commit
`38d4d6a1ed1f5026a8ea0300fa7257cfaadefa02`), in particular
`operations/ID.md` (key IDs) and `operations/Wrap/pie.md` (PIE key wrapping).
