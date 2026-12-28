# @code-fixer-23/pi-completion-carapace

`@code-fixer-23/pi-completion-carapace` brings Carapace-powered shell completion and searchable shell history into Pi. It reduces the friction of writing commands in Pi's editor by suggesting commands and arguments after `!`, while also making previously used commands easy to find and rerun without leaving the session. The package integrates with Pi through two extension entrypoints: one wraps Pi's autocomplete provider and one adds a shell-history picker plus extension settings. Together they support a workflow in which an agent can compose shell commands with live completion, recover a command from Bash, Nushell, PowerShell, Zsh, or Fish history, execute the original command in the current working directory, and receive a bounded result with the full output preserved when necessary.

[![npm version](https://img.shields.io/npm/v/%40code-fixer-23%2Fpi-completion-carapace)](https://www.npmjs.com/package/@code-fixer-23/pi-completion-carapace)
[![npm downloads](https://img.shields.io/npm/dm/%40code-fixer-23%2Fpi-completion-carapace)](https://www.npmjs.com/package/@code-fixer-23/pi-completion-carapace)
[![license](https://img.shields.io/github/license/louiss0/pi-packages)](https://github.com/louiss0/pi-packages/blob/main/LICENSE)
[![CI](https://github.com/louiss0/pi-packages/actions/workflows/ci.yml/badge.svg)](https://github.com/louiss0/pi-packages/actions/workflows/ci.yml)

![Pi Carapace Completion](https://raw.githubusercontent.com/louiss0/pi-packages/main/pi-completion-carapace/assets/Pi-Carapace-Completion-Big.png)

![Pi Preview](https://raw.githubusercontent.com/louiss0/pi-packages/main/pi-completion-carapace/assets/Pi-Carapace-Completion-Promo.png)

## Installation

Install the package through Pi's package manager:

```sh
pi install npm:@code-fixer-23/pi-completion-carapace
```

The package manifest loads both extension entrypoints automatically:

- `extensions/carapace-completion.ts`
- `extensions/shell-history.ts`

Carapace completion requires the `carapace` executable to be available on `PATH`. Shell history works with Bash, Nushell, PowerShell, Zsh, and Fish when the selected shell and its history source are available. This package is extension-only; it does not ship prompts, skills, or themes.

## Package contents

The Pi-facing entrypoints are kept in `extensions/`. Feature implementation lives in the Pi-independent `shared/completion/` and `shared/history/` directories, where host behavior is supplied through narrow execution, settings, UI, and notification callbacks. This keeps the completion and history workflows testable without requiring a running Pi session. `fixtures/history/` contains representative history files used by the parser tests, including Bash, Fish, Nushell, PowerShell, and Zsh formats. The `test/` and `shared/**/*.test.ts` files cover entrypoints and parsing workflows, `scripts/benchmark-completion.ts` measures completion behavior, `scripts/create-extension.ts` supports extension scaffolding, and `docs/adr/` records package design decisions.

## carapace-completion

The `carapace-completion` extension adds Carapace suggestions to Pi's editor without replacing Pi's normal autocomplete behavior. It is specifically intended for shell commands entered with a leading `!`.

### Features

#### Shell-aware `!` completion

When the editor contains a single-line shell prompt whose first non-whitespace character is `!`, the extension parses the current Bash-like command context and asks Carapace for suggestions. It understands the difference between a command name and its arguments, preserves the current working directory, and avoids offering shell-command suggestions inside comments. Input that is not in this shell context continues through Pi's existing autocomplete provider.

At the command position, suggestions come from Carapace's command catalog. After a command has been selected or typed, the extension requests argument candidates for that command and filters them against the text already entered. Matching follows the environment's `CARAPACE_MATCH` or `CASE_INSENSITIVE` setting when either enables case-insensitive matching. If Carapace has no usable candidate, Pi's normal file completion remains available, which is particularly useful for redirection targets and path-like arguments.

#### Completion lifecycle

The completion workflow begins at `session_start`. The extension adapts `pi.exec` to Carapace's execution contract, starts a background command-catalog prefetch, and registers a provider factory with Pi's editor. Each editor request then either delegates to Pi for ordinary text or routes the `!` shell context through the Carapace provider. Command candidates are cached for responsive reuse; argument requests are prefetched while the user pauses after a command and are awaited when Pi asks for a forced completion. If the editor context changes before a request finishes, the older request is cancelled or discarded so stale suggestions cannot replace the current ones.

Carapace is invoked with its Nushell completion output mode and `CARAPACE_UNFILTERED=1`; the extension performs the final prefix filtering and insertion decision locally. A failed or unavailable Carapace request therefore degrades to no shell candidates or Pi's file-completion fallback instead of breaking the editor's general completion flow.

#### Insertion behavior

Selecting a command inserts the command value and normally adds a trailing space so argument completion can begin immediately. If whitespace already follows the cursor, the extension does not add a duplicate space. Argument candidates are inserted without changing the rest of the command line. Values returned by Carapace are used for insertion while display labels and descriptions remain available to Pi's completion UI.

## shell-history

The `shell-history` extension turns recent interactive shell commands into a searchable Pi picker. It reads history from the shell profile selected in settings, displays recent unique commands, and executes the original command text through that same shell family after selection.

### Shortcuts

#### <kbd>Ctrl</kbd>+<kbd>H</kbd>

Opens a centered shell-history picker for the active profile. Type to narrow the displayed commands, then select a command to execute it in Pi's current working directory. Multiline commands are flattened only for display, using `⏎` markers; the original multiline command is retained and passed to the shell unchanged. Commands that invoke `pi` itself, blank entries, and duplicate commands are omitted so the picker stays focused on reusable shell work. The picker considers the newest 200 raw history entries before filtering and deduplication.

### Features

#### Shell-profile and history workflow

The history lifecycle starts when the extension initializes: it registers its settings with `pi-extension-settings` and installs the `Ctrl`+`H` shortcut. When the shortcut is pressed, the extension reads the profile for the current project directory, resolves a shell execution plan, and loads history through the adapter for that shell. With `shellProfile` set to `auto`, it follows the confidently detected shell that launched the Pi process; if detection is inconclusive, it reports the problem and asks the user to choose a profile explicitly. Explicit profiles skip detection but still verify that the required shell executable or Pi shell operation is available.

Once history is available, the adapter preserves command text while normalizing ordering, display formatting, and duplicates. The picker title identifies the source shell—for example, `Bash History` or `PowerShell History`—so the user can tell which history is being searched. After selection, the extension dispatches the original command through Bash operations for Bash or through the profile's executable and command flag for Nushell, PowerShell, Zsh, and Fish. The execution result is then converted into a Pi notification; unavailable profiles, unreadable history, empty histories, cancellation, and command failures are reported at the point in the workflow where they occur.

The supported `shellProfile` choices are:

- `auto` (default) detects the launching shell and uses it for both history lookup and execution.
- `bash` uses Pi's local Bash operations and reads `$HISTFILE`, falling back to `~/.bash_history`.
- `nushell` queries Nushell with `history | get command | to json --raw` and executes selections with `nu -c`.
- `powershell` reads the PSReadLine `ConsoleHost_history.txt` source and executes selections with `pwsh` or `powershell -Command`.
- `zsh` reads `$HISTFILE`, falling back to `~/.zsh_history`, and executes selections with `zsh -c`.
- `fish` reads the configured Fish history session and executes selections with `fish -c`.

#### Output limits and preservation

The `maxOutputLines` and `maxOutputBytes` settings control when a selected command's output is considered too large to show in full in a Pi notification. The defaults are Pi's `DEFAULT_MAX_LINES` and `DEFAULT_MAX_BYTES`; invalid or non-positive values fall back to those defaults. Output from standard output and standard error is combined for presentation while the command's exit code remains visible.

When output exceeds either limit, the extension writes the complete result to a private temporary file and shows a bounded tail preview with the output size and saved-file path. If writing the spill file fails, the notification reports that failure while still showing the preview. This preserves access to large logs without flooding the Pi session or silently discarding command output.

## Development

Run package tasks through Nx from the workspace root:

```sh
pnpm nx run pi-completion-carapace:typecheck
pnpm nx run pi-completion-carapace:test
pnpm nx run pi-completion-carapace:benchmark
pnpm nx run pi-completion-carapace:metadata
pnpm nx run pi-completion-carapace:check
```

The test suite covers the extension entrypoints, Carapace caching and completion parsing, shell-profile detection, all supported history formats, command execution, output truncation, and output spill behavior. The shared implementation intentionally has no Pi runtime imports; changes to Pi integration should generally stay in the corresponding file under `extensions/`, while changes to parsing or workflow behavior belong under `shared/`.

## License

MIT
