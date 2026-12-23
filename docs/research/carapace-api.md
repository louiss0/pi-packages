# Research: Programmatic completion from Carapace (`carapace-bin` 1.6.4)

Date: 2026-12-23. All probes run against the locally installed `carapace-bin 1.6.4`
(winget install, on PATH) on Windows 11, git-bash, in `C:/Users/bvlou/projects/pi-packages`
unless noted otherwise.

## TL;DR

- Invocation: `carapace <completer> nushell <word1> <word2> … <wordN> <partial-or-empty-current-word>`.
  The command name appears **twice** (once as completer name, once as `word1`). The **last
  positional argument is the word being completed**; pass `""` when the cursor sits after whitespace.
- The `nushell` shell parameter makes stdout a **clean JSON array** of
  `{value, display, description?, style?}` — the only machine-friendly format. Use it.
- Latency on this Windows machine: **~40 ms process floor, ~80 ms trivial static completion,
  ~220–420 ms typical git completions warm, 0.9–2.3 s cold/branch-heavy**. Too slow for naive
  per-keystroke invocation — needs caching/prefetch design (see recommendation).
- `CARAPACE_UNFILTERED=1` makes carapace skip prefix filtering so you can fetch once per
  word-start and re-filter client-side per keystroke. This is the key enabler for a hot path.

---

## 1. Exact invocation shape

### Reverse-engineered from the shell integration scripts

`carapace _carapace bash` generates this callback (abridged):

```bash
data=$(echo "${compline}''" | xargs carapace "${command}" bash 2>/dev/null)
# retry with appended ' and " to close open quotes
```

where `compline` is `COMP_LINE` **truncated at `COMP_POINT`** (cursor). So the protocol is:

1. Take the command line **up to the cursor only** (everything after the cursor is ignored).
2. Tokenize it with shell-like quoting rules (`xargs` does this in bash: quotes are stripped,
   whitespace splits, no operator expansion).
3. Invoke `carapace <command-name> <shell> <token1> … <tokenN>` where the final token is the
   partial word under completion. If the line ends in whitespace, the final token is `""`
   (the bash script achieves this by appending `''` before xargs).

`carapace _carapace nushell` confirms the same shape and reveals the JSON output mode:

```nu
carapace $spans.0 nushell ...$spans | from json
```

Nushell passes its completion `spans` (already tokenized, first span = command name) directly.
Note both scripts **strip the `.exe` suffix** from the command name before invoking
(`str replace --regex '\.exe$' ''` in nushell) — passing `git.exe` as completer name silently
yields no completions.

### Concrete verified examples (exact argv → exact stdout)

**Subcommand completion** — `carapace git nushell git che`:

```json
[{"value":"checkout ","display":"checkout","description":"Switch branches or restore working tree files","style":{"fg":"blue"}},{"value":"checkout-index ","display":"checkout-index","description":"Copy files from the index to the working tree","style":{"fg":"yellow","attr":"d"}}, …]
```

(8 candidates; `check-attr`, `check-ignore`, `check-mailmap`, `check-ref-format`, `checkout`,
`checkout-index`, `cherry`, `cherry-pick`.)

**Flag completion** — `carapace git nushell git commit --`:
45 candidates, each like:

```json
{"value":"--amend ","display":"--amend","description":"amend previous commit"}
```

Partial flag input works by prefix: `carapace git nushell git commit --cle` →
`[{"value":"--cleanup ","display":"--cleanup","description":"how to strip spaces and #comments from message", …}]`.

**Flag-value completion** — `carapace git nushell git commit --cleanup=`:

```json
{"value":"--cleanup=strip ","display":"strip","description":"strip empty lines and trailing whitespace"}
```

Note: `value` is the **full replacement for the current word** (including the `--cleanup=` prefix),
while `display` is just the value part.

**Positional (branch) completion** — `carapace git nushell git checkout ""`:

```json
{"value":"main ","display":"main","description":"fix(pi-extension-manager): survive console close during pi sel..","style":{"fg":"blue"}}
```

Branch descriptions are the last commit message, truncated. Omitting the final `""` changes the
meaning entirely: `carapace git nushell git checkout` completes the word `checkout` itself
(yields `checkout `, `checkout-index `) — the last argv element is **always** the word under completion.

**File completion with spaces** — in a dir with `file with spaces.txt`, `normal.txt`, `subdir/`:

```
carapace bat nushell bat fi  →  [{"value":"\"file with spaces.txt\" ","display":"file with spaces.txt"}]
```

- `value` is **already shell-quoted** (double quotes added by carapace). `display` is unquoted.
- Directories: `{"value":"subdir/","display":"subdir/"}` — end in `/` and have **no trailing space**.
- Plain files: `"value":"normal.txt "` — trailing space.

**Unknown command** — `carapace nosuchcmd nushell nosuchcmd ""`:
stdout empty (0 bytes), stderr empty, **exit code 0**.

### What the shell parameter changes

Same input `carapace git <shell> git che`:

| shell       | stdout format |
|-------------|---------------|
| `bash`      | `true\x01` or `false\x01` (nospace flag + SOH byte), then newline-separated raw values, no descriptions |
| `fish`      | `value<TAB>description` per line |
| `nushell`   | clean JSON array `[{value, display, description?, style?}]` — **best for programmatic use** |
| `elvish`    | JSON object `{"Candidates":[{"Value","Display","Description","CodeSuffix","Style"}]}` |
| `powershell`| JSON array but `ListItemText` is littered with embedded ANSI escape sequences |

Unknown/garbage shell parameter (e.g. `nosuchshell`): empty stdout, exit 0.

### Bash-format details (for completeness)

Raw bytes of `carapace git bash git che`:

```
true\x01check-attr\ncheck-ignore\n…\ncherry-pick\n
```

First byte sequence `<true|false>\x01` is the nospace flag; candidates are LF-separated (no CR on
Windows), trailing LF after the last candidate. No descriptions. Don't use this format.

## 2. Output format semantics (nushell JSON)

Array elements, all keys optional except `value`/`display`:

- `value` — exact string to insert **as replacement of the current word**. Includes a trailing
  space when the completion is "final" (nospace=false); no trailing space when insertion continues
  (directories ending `/`, some positional values, e.g. `git log ma` → `"value":"main"` — carapace
  decides per action; insert it verbatim).
- `display` — what to show in the menu (never quoted, no trailing space).
- `description` — optional; omitted entirely when empty. May contain `\n`? (none observed;
  single-line in practice) and HTML-ish chars escaped as `\u003c` etc. — standard Go
  `encoding/json` HTML escaping; any JSON parser decodes transparently.
- `style` — optional `{"fg":…,"bg":…,"attr":…}`; `"attr":"d"` = dim/deprecated-ish, `"b"` = bold.
  Roughly a "kind" signal: blue fg on branches/flags-with-args, dim attr on auxiliary/deprecated
  subcommands, red bold on errors. There is no explicit `kind` field — derive kind from
  context (flag vs positional) and style if wanted.

### Parsing pitfalls

- **Values are pre-quoted for shells**: `"file with spaces.txt" `. If your editor buffer isn't
  shell-syntax-aware you must either keep the quoting (correct for real shells) or unquote.
- **Input tokenization is the caller's job**: carapace expects argv words already unquoted.
  Passing a raw quote char inside the partial word (`bat "fi`) yields `[]`. Passing the unquoted
  content `file w` (as one argv element) correctly completes `"file with spaces.txt" `. You must
  implement shell-like tokenization of the buffer text up to the cursor.
- Errors are encoded as **fake candidates** (see §4) — filter `value == "ERR"`/`"_"` out.
- Prefix filtering is done by carapace against the raw current word, case-**sensitive** by default
  (`CARAPACE_MATCH=1` or `CASE_INSENSITIVE` flips it — verified: `bat FI` then matches).

## 3. Latency measurements (Windows 11, Node `execFileSync` wall clock, includes spawn)

Warm-cache steady state (bench of 10–20 runs after warmup, median):

| invocation | median | range observed across batches |
|---|---|---|
| `carapace --version` (process floor) | ~39 ms | 37–58 ms |
| node spawn control | ~55 ms | — |
| `chmod nushell chmod --` (static flags, no ext cmd) | ~80 ms | 73–201 ms |
| `git nushell git che` (static subcommands) | ~217 ms | 200–826 ms |
| `git nushell git commit --` (static flags) | ~495 ms first batch | 360–740 ms |
| `git nushell git add ""` (files) | ~424 ms | 373–434 ms |
| `git nushell git checkout ""` (branches, dynamic) | ~408 ms warm | **749–2287 ms cold/branchy** |
| `gh nushell gh ""` | ~342 ms | 294–366 ms |
| unknown command | ~78 ms warm | 258–491 ms cold |

Critical observations:

- **Cold vs warm is a 3–5× difference.** First-run-after-idle costs are dominated by Windows
  Defender real-time scanning of `carapace.exe` and the child `git.exe` processes plus disk cache.
- Dynamic completions (branches, files) cost more because carapace itself spawns `git`/`gh`
  child processes — each Windows process spawn is ~40–60 ms floor.
- Even "static" git completion (~220 ms) is much pricier than chmod (~80 ms): the git completer
  performs repo/context detection work per invocation.
- No caching was observed to help repeated identical invocations: timings don't drop beyond
  OS-level warmup, and no cache files appeared (see below).

**Verdict: not fast enough for naive per-keystroke spawning.** At 200–500 ms typical (and 1–2 s
worst case), direct invocation lags typing badly. With the caching strategy in §7 (fetch once per
word-start with `CARAPACE_UNFILTERED=1`, re-filter client-side), the perceived cost is one async
invocation per word, which is acceptable.

### What's in the cache dir

`C:/Users/bvlou/AppData/Local/carapace` contained only `.shims/` — per-completer files used for
shell-completion shimming/bridging — before and after all probes. Carapace's documented cache
("Some completions are cached") is opt-in per action inside carapace-bin (`.Cache(timeout, keys)`
on expensive actions like `brew`/`docker`); none of the git/gh probes wrote cache entries.
`carapace --clear-cache` exists for manual invalidation. Config lives in
`C:/Users/bvlou/AppData/Roaming/carapace` (`carapace.yaml`, `overlays/`, `specs/`).

## 4. Degradation behavior

| case | result |
|---|---|
| unknown completer (`carapace nosuchcmd nushell nosuchcmd ""`) | empty stdout, empty stderr, exit 0 |
| `.exe` suffix in completer name (`git.exe`) | empty stdout, exit 0 — **strip it yourself** |
| unknown shell parameter | empty stdout, exit 0 |
| unknown subcommand (`git nosuchsub ""`) | `[]` (valid empty JSON), exit 0 |
| command valid but runtime error (git completion outside a repo) | `[{"value":"ERR","display":"ERR","description":"fatal: not a git repository…","style":{"fg":"red","attr":"b"}},{"value":"_","display":"_"}]`, exit 0 |
| unknown flag input (`git commit --xyz`) | `[]`, exit 0 (unless `CARAPACE_LENIENT=1`) |
| `carapace` with zero args | usage error to stderr, non-zero exit |
| `carapace <completer> <shell>` with NO word args | prints a shell integration snippet, **not** completions — never call it this way |
| partial current word with embedded quote chars | `[]` — tokenize/unquote before passing |

Everything degrades **silently with exit 0** — the integration cannot rely on exit codes or
stderr; treat empty stdout as "no completions" and filter the `ERR`/`_` pseudo-candidates.

## 5. Custom YAML specs

Specs dir: `C:/Users/bvlou/AppData/Roaming/carapace/specs`. Verified live: dropping
`zztestspec.yaml` in and immediately completing worked with no cache flush or restart:

```yaml
name: zztestspec
description: test spec
flags:
  --alpha: first flag
  --beta=: beta with value      # trailing '=' means the flag takes a value
completion:
  positional:
    - [alpha, beta, gamma]
```

- `carapace zztestspec nushell zztestspec --` → both flags as JSON candidates.
- `carapace zztestspec nushell zztestspec ""` → `alpha`/`beta`/`gamma` positional values.
- Pickup is per-invocation (spec dir scanned at load), and specs **register new completer names**:
  the user's existing `pi.yaml` spec is why `pi` appears in `carapace --list`. The full schema is
  available via `carapace --schema`. An extension can ship specs by writing them into the user
  specs dir (or documenting their installation); there is no documented env var for an additional
  specs path — writing to the canonical dir is the supported route. (`CARAPACE_BRIDGES`,
  `CARAPACE_EXCLUDES` exist for other customization.)

## 6. Environment variables that matter (from `internal/env/env.go` + docs)

| var | effect |
|---|---|
| `CARAPACE_UNFILTERED=1` | **skip the final prefix-filtering step** — verified: `git che` returns 157 candidates instead of 8. Foundation for client-side re-filtering. |
| `CARAPACE_MATCH=1` (or `CASE_INSENSITIVE`) | case-insensitive prefix matching |
| `CARAPACE_LENIENT=1` | allow unknown flags (completes past them) |
| `CARAPACE_HIDDEN=1/2` | include hidden commands/flags |
| `CARAPACE_SHELL` | explicit shell override (avoids parent-process detection); irrelevant when passing the shell positionally |
| `CARAPACE_DESCRIPTION_LENGTH` | description truncation length (default 80) |
| `CARAPACE_BRIDGES` | implicit bridges (`zsh,fish,bash,inshellisense`) for commands carapace-bin has no native completer for — affects unknown-command cost/output |
| `CARAPACE_LOG=1` | debug logging |
| `NO_COLOR` / `CLICOLOR=0` | disable color styling |

## 7. Windows-specific quirks observed

- **Process spawn is the dominant cost**: ~40–60 ms floor per process; carapace completions spawn
  further child processes (`git` several times for branch completion). Defender real-time scanning
  makes cold runs 3–5× slower than warm runs with high variance.
- `.exe` suffix must be stripped from the command/completer name (shell scripts do this; you must too).
- File completion emits **forward-slash** paths (`subdir/`) even on Windows — consistent with shell usage.
- JSON output uses LF only (no CRLF) — verified at byte level (`]0a` ending).
- Go's `encoding/json` escapes `<`, `>`, `&` as `\u003c` etc. in descriptions (harmless for parsers).
- The nushell integration script hardcodes `carapace.exe`; the binary name on Windows is `carapace.exe`
  but spawning `carapace` from Node resolves fine.
- `xargs`-based tokenization in the bash shim is a hint, not a guarantee: no operators (`|`, `;`, `&&`)
  are modeled. Multi-command lines are outside carapace-bin's design — tokenization should split at
  operators and complete the last command segment (unverified edge; treat as extension-side work).

## Integration recommendation for `pi-completion-carapace`

1. **Spawn shape**: `carapace <cmd> nushell <tokens…> ""|partial` with tokens produced by your own
   shell-like tokenizer over the buffer text **up to the cursor**; strip quotes during tokenization,
   strip `.exe` from the command name, and always append the current partial word (or `""`) as the
   final argv element. Parse stdout as JSON; ignore exit codes (always 0); drop candidates with
   `value` of `ERR` or `_` (surface `ERR`'s description as a diagnostic once).
2. **Insertion**: replace the current word with `value` verbatim — trailing space and shell-quoting
   are already correct-by-construction; use `display`/`description` for the menu UI; derive "kind"
   heuristically (leading `-` = flag, trailing `/` = directory, style fg/attr otherwise).
3. **Latency design — required, not optional**: never invoke synchronously per keystroke.
   - On word-start (or token boundary change), fire one async invocation with
     `CARAPACE_UNFILTERED=1` and cache the full candidate set keyed by the argv prefix.
   - Re-filter client-side per keystroke as the partial word grows (cheap string prefix match,
     respecting case sensitivity config). Only re-invoke when the token structure changes
     (space, `=`, `/` boundaries) or after a TTL.
   - Debounce invocations ~150 ms; show stale-cache results while a refresh is in flight.
   - Budget: ~80 ms static-best-case, ~220–420 ms dynamic — one async hit per word is acceptable,
     one per keystroke is not.
4. **Prefetch** subcommand/flag candidates for the active command at trigger time (the `#` trigger):
   first invocation is the most expensive one; overlapping it with the user's first keystrokes
   hides most of the latency.
5. **Custom specs**: ship YAML specs for tools users care about and install them into
   `%APPDATA%/carapace/specs` (pickup is immediate). The format is simple (`name`, `description`,
   `flags` with `=`/`[]` suffixes, `completion.positional` lists).
6. **Graceful degradation**: empty output / unknown commands are silent — show "no completions"
   and fall back to whatever the editor already offers. Expect carapace to cover ~600+ commands;
   outside that set it adds nothing.
