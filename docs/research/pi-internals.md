# Pi internals: shell execution and editor autocomplete

Research target: `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` as installed in this workspace. Both are version `1.8.0` (`node_modules/@earendil-works/pi-coding-agent/package.json:2-4`, `node_modules/@earendil-works/pi-tui/package.json:2-4`). Their package metadata points at `github.com/earendil-works/pi`, in `packages/coding-agent` and `packages/tui` respectively (`node_modules/@earendil-works/pi-coding-agent/package.json:90-94`, `node_modules/@earendil-works/pi-tui/package.json:45-49`). Unless otherwise stated, paths below are relative to this repository root and line numbers refer to the installed `1.8.0` files.

## 1. Does Pi's `bash` tool require Bash, and how does execution work?

### Short answer

- **Native Windows: yes, some Bash executable must be installed and discoverable.** Pi checks a configured `shellPath`, Git Bash in standard locations, Git Bash belonging to the `git.exe` on `PATH`, then `bash.exe` on `PATH`. If none exists, shell resolution throws a `No bash shell found` error; unlike Unix, there is no `sh` fallback (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:123-164`).
- **Unix-like systems: strictly speaking, no.** Pi first tries `/bin/bash`, then `bash` on `PATH`, but finally falls back to `sh -c` (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:165-173`). The public docs describe the same behavior and warn that Bash-specific setup fails when Pi has fallen back to `sh` (`node_modules/@earendil-works/pi-coding-agent/docs/shell-aliases.md:16`, `node_modules/@earendil-works/pi-coding-agent/docs/shell-aliases.md:85-87`).
- **Pi does not bundle a fallback Bash in this execution path.** The implementation contains only external-shell discovery followed by a Windows error; the Windows documentation tells users to install Git for Windows, put another Bash on `PATH`, or configure `shellPath` when discovery fails (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:123-164`, `node_modules/@earendil-works/pi-coding-agent/docs/windows.md:19-33`).

### Shell resolution

The type-level contract documents the intended resolution order: explicit `shellPath`; on Windows, Git Bash in known locations, then Git Bash associated with Git on `PATH`, then `bash` on `PATH`; on Unix, `/bin/bash`, then `bash` on `PATH`, then `sh` (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.d.ts:9-16`).

The implementation details are:

1. An explicit `shellPath` must exist or resolution throws (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:123-130`).
2. On Windows Pi probes `%ProgramFiles%\Git\bin\bash.exe` and `%ProgramFiles(x86)%\Git\bin\bash.exe` (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:131-146`).
3. It then asks the `git.exe` on `PATH` for `GIT_SHELL_PATH` and derives that installation's `bin\bash.exe`; this intentionally precedes generic `bash.exe` lookup because the generic lookup often finds the WSL launcher first (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:96-115`, `node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:147-152`).
4. Only then does it accept `bash.exe` on `PATH`, which may be Cygwin, MSYS2, WSL, or another Bash implementation (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:153-157`).
5. If all of those fail on Windows, resolution throws with installation/configuration guidance (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:158-163`).
6. On Unix it tries `/bin/bash`, then `bash` on `PATH`, then returns `{ shell: "sh", args: ["-c"] }` (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:165-173`).

The user-facing Windows documentation presents the same five-step resolution list and confirms that `!` commands use Git Bash/Bash on native Windows (`node_modules/@earendil-works/pi-coding-agent/docs/windows.md:15-33`). The shell-configuration documentation states that both the model-facing built-in `bash` tool and user-entered `!command`/`!!command` use the same resolved Bash executable (`node_modules/@earendil-works/pi-coding-agent/docs/shell-aliases.md:7-16`).

### How commands reach the shell

Pi starts a separate, non-interactive shell process for each Bash command (`node_modules/@earendil-works/pi-coding-agent/docs/shell-aliases.md:3`). The normal form is `bash -c <command>`, but Pi has three command transports:

- normal shells: append the command to shell arguments after `-c`;
- legacy WSL `bash.exe`: run `bash -s` and write the command to stdin;
- Windows Bash implementations such as Git Bash/MSYS2/Cygwin: pass the command in the `PI_BASH_COMMAND` environment variable and execute a small `-c` runner that evals it, because the Cygwin runtime can corrupt long or newline-containing command lines (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:20-35`).

The Windows docs separately mention the legacy-WSL stdin behavior (`node_modules/@earendil-works/pi-coding-agent/docs/windows.md:60-65`).

The local process backend is `createLocalShellOperations()`. It resolves the shell configuration, verifies that the working directory exists, chooses the transport, and calls Node `spawn()` with:

- `cwd` set to the requested directory,
- stdout and stderr piped,
- stdin either ignored or piped depending on transport,
- `detached` on non-Windows so Pi can kill the process group,
- `windowsHide: true` on Windows,
- either the supplied environment or Pi's shell environment (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:60-84`).

It forwards both stdout and stderr chunks to the same `onData` callback (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:115-117`). Aborts and timeouts kill the whole process tree, not just the shell process (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:96-123`); the cross-platform tree-kill helper uses `taskkill /F /T` on Windows and negative-pid process-group kills on Unix-like systems (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:260-307`). A signal-terminated shell is converted to the shell-style exit code `128 + signal` where possible (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:127-140`).

Pi's shell environment is the process environment with Pi's managed binary directory prepended or preserved in `PATH` (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:201-212`). Separately, the model-facing shell tool can inject session metadata (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`) before the spawn hook runs (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:162-184`).

### PowerShell is not a Bash fallback for `!`

Windows has an optional model-facing `powershell` tool. It can replace the model-facing `bash` tool in `defaultTools`, but the docs explicitly say editor `!` and `!!` commands continue to use Bash (`node_modules/@earendil-works/pi-coding-agent/docs/windows.md:35-57`). Therefore PowerShell does not remove the Bash requirement for user shell escapes unless an extension intercepts those escapes.

## 2. What are `BashOperations` and the `user_bash` override point?

### The interface is deliberately small

`BashOperations` contains exactly one operation, `exec`. It receives:

- the command string,
- a working directory,
- an `onData(Buffer)` streaming callback,
- an optional abort signal,
- an optional timeout in seconds,
- an optional environment,

and resolves to `{ exitCode: number | null }` (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.d.ts:34-55`).

That means the operations interface is a **process execution backend**, not a complete Bash-result pipeline. Output decoding, ANSI stripping, sanitization, truncation, temp-file persistence, cancellation shaping, and session recording are Pi-side responsibilities around it. `executeBashWithOperations()` calls `operations.exec()`, accumulates output, strips ANSI, sanitizes control characters, truncates, writes full output to a temp file when needed, and returns a `BashResult` (`node_modules/@earendil-works/pi-coding-agent/dist/core/bash-executor.js:15-112`; interface in `node_modules/@earendil-works/pi-coding-agent/dist/core/bash-executor.d.ts:29-34`).

### Default implementation

`createLocalBashOperations()` is just the shared local process backend bound to `getShellConfig()`:

```text
createLocalBashOperations(options)
  -> createLocalShellOperations("bash", () => getShellConfig(options?.shellPath))
```

That is visible directly in the implementation (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:153-161`). `createLocalBashOperations`, `createLocalPowerShellOperations`, and the `BashOperations` type are exported from the package root (`node_modules/@earendil-works/pi-coding-agent/dist/index.d.ts:26`).

The extension documentation explicitly says that, for `user_bash`, extensions can reuse Pi's local backend through `createLocalBashOperations()` or `createLocalPowerShellOperations()` rather than reimplementing spawning, shell resolution, and process-tree termination (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:2438-2443`).

### What `user_bash` covers

The event is fired only for user shell escapes: interactive or RPC commands beginning with `!` or `!!`. Its event fields are `command`, `excludeFromContext` (`true` for `!!`), and `cwd` (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:925-934`). In the interactive submit path, Pi trims the editor text, detects a leading `!`, strips one or two exclamation marks, and calls `handleBashCommand()` (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2718-2724`, `node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2866-2881`). RPC has a parallel `"bash"` command path (`node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:456-477`).

A handler can return exactly one of two shapes:

1. `{ operations: BashOperations }` — Pi executes the command through that backend;
2. `{ result: BashResult }` — the extension claims execution is already handled and Pi records/displays the supplied completed result (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1127-1136`).

Returning `undefined` passes to the next handler and eventually to local execution. A valid result stops propagation. Handler errors are fail-closed: they block the command rather than silently falling back to local execution (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:988-1015`; documented in `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:1103-1108`).

In interactive mode Pi emits `user_bash`, either records a supplied full result or passes supplied operations into `session.executeBash()` (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:6120-6180`). `AgentSession.executeBash()` applies `shellCommandPrefix`, chooses the supplied operations or `createLocalBashOperations({ shellPath })`, executes through `executeBashWithOperations()`, and records the result in session history (`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3301-3317`). RPC performs the same operations/result split (`node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:459-477`).

### Boundary: user shell escapes versus the model-facing `bash` tool

`user_bash` interception does **not** by itself replace the model-facing tool named `bash`. The docs describe `user_bash` as firing for `!`/`!!` commands (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:1076-1081`), while model tools are separately registered or created through `createBashTool()` / tool-definition factories (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:2435-2458`).

The reference extension demonstrates the split:

- it registers a replacement model-facing tool named `bash` implemented with Nushell (`pi-bash-tooljack-nu/src/index.ts:410-491`);
- it separately builds `nuOperations: BashOperations` and returns them from `pi.on("user_bash")` (`pi-bash-tooljack-nu/src/index.ts:493-555`).

### Can an extension ride Pi's execution path?

**Yes, for Bash-compatible execution.** The documented pattern is to wrap `createLocalBashOperations()` in a custom `operations.exec` and rewrite the command before delegating (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:1093-1101`). Because Pi still calls `executeBashWithOperations()` and `session.executeBash()` after the `user_bash` handler returns operations, the extension keeps Pi's streaming, cancellation, output processing, truncation, session recording, and display behavior (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:6160-6180`, `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3301-3317`).

There are two important qualifications:

1. `createLocalBashOperations()` is Bash-specific. It uses Pi's Bash shell-resolution and Bash argument/transport logic (`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:159-161`, `node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:20-35`). It is not a general “run any shell language” API. A Nushell backend such as `pi-bash-tooljack-nu` still has to spawn `nu` itself because the syntax and process invocation differ (`pi-bash-tooljack-nu/src/index.ts:493-549`).
2. For executing an ordinary binary with arguments — for example a completion binary — Pi exposes `pi.exec(command, args, options)` (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1337-1338`). Despite the terse “shell command” comment, the implementation uses `spawn(command, args, { shell: false })`, so it does not require or invoke Bash (`node_modules/@earendil-works/pi-coding-agent/dist/core/exec.js:15-24`). The extension loader wires `pi.exec` directly to that utility (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js:342-345`).

## 3. Pi editor autocomplete machinery

### Architecture

Pi's interactive mode builds a base `CombinedAutocompleteProvider` from built-in slash commands, prompt-template commands, extension commands, and skill commands, then wraps it with every registered extension autocomplete wrapper (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:559-637`, `node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:639-653`). `ctx.ui.addAutocompleteProvider(factory)` appends a wrapper and rebuilds the chain (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2270-2273`; factory type in `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:70-72`).

The composition is manual delegation: a custom provider inspects the context first and either returns its own suggestions or calls `current.getSuggestions(...)`; similarly it can delegate `applyCompletion()` and `shouldTriggerFileCompletion()` (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:3030-3073`). Later wrappers are outermost because each wrapper receives the provider chain built so far (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:639-648`). There is no independent per-trigger-provider dispatch or conflict registry: trigger characters merely cause the single composed provider chain to be consulted.

### `AutocompleteProvider` API surface

The exact contract is (`node_modules/@earendil-works/pi-tui/dist/autocomplete.d.ts:17-30`):

```ts
interface AutocompleteProvider {
  triggerCharacters?: string[];
  getSuggestions(lines, cursorLine, cursorCol, { signal, force? }): Promise<AutocompleteSuggestions | null>;
  applyCompletion(lines, cursorLine, cursorCol, item, prefix): {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
  };
  shouldTriggerFileCompletion?(lines, cursorLine, cursorCol): boolean;
}
```

Important implications:

- `getSuggestions()` is asynchronous and receives an abort signal plus a `force` flag (`node_modules/@earendil-works/pi-tui/dist/autocomplete.d.ts:20-23`).
- It receives the entire editor as `lines: string[]`, not just the current line or text before the cursor (`node_modules/@earendil-works/pi-tui/dist/autocomplete.d.ts:20`).
- It returns `{ items, prefix }` or `null`; items have only `value`, `label`, and optional `description` in the public type (`node_modules/@earendil-works/pi-tui/dist/autocomplete.d.ts:1-16`).
- `applyCompletion()` is synchronous. It receives the full line array, cursor position, selected item, and the prefix returned earlier, and must return the replacement line array plus the new cursor position (`node_modules/@earendil-works/pi-tui/dist/autocomplete.d.ts:24-28`). The editor installs that result directly (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:2052-2059`).
- `shouldTriggerFileCompletion()` is consulted only before forced completion; if absent, forced completion is allowed (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1900-1909`).

### Built-in trigger characters and claimed syntax

| Input | Is it an autocomplete trigger? | What Pi does with it |
|---|---:|---|
| `@` | **Yes, hard-coded default** | Built-in fuzzy file-reference completion. `CombinedAutocompleteProvider` checks an `@` prefix before slash or plain path handling (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:213-229`). |
| `#` | **Yes, hard-coded default, but not implemented by the base provider** | The editor always includes `#` as a default trigger (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:169-171`). The base combined provider has branches for `@`, slash commands, and paths, not `#` (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:213-289`); Pi's own extension example uses `#` for issue completion (`node_modules/@earendil-works/pi-coding-agent/examples/extensions/github-issue-autocomplete.ts:91-127`). |
| `/` | **Special-cased; not available as a custom trigger character** | Typing `/` at the start of the first editor line opens slash-command completion (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1001-1006`). Slash menus are allowed only on editor line 0 (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1816-1834`). Explicit provider trigger characters equal to `/` are discarded (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1939-1946`). |
| `!` | **No built-in autocomplete trigger** | `!` is not in the default trigger set (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:169-171`). It is instead interpreted as a shell escape when the editor is submitted (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2866-2881`). Nothing in the editor's custom-trigger filter rejects `!`; only `/`, whitespace, duplicates, and multi-character strings are rejected (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1939-1946`). |
| Tab | **Forced completion key** | When no menu is open, Tab invokes slash completion in a slash-command-name context, otherwise forced file completion (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:631-634`, `node_modules/@earendil-works/pi-tui/dist/components/editor.js:1882-1899`). The README summarizes this as file path completion via Tab (`node_modules/@earendil-works/pi-tui/README.md:464-469`). |

The hard-coded defaults are `@` and `#`; custom provider characters are appended if they are exactly one character, non-whitespace, not `/`, and not already present (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:169-171`, `node_modules/@earendil-works/pi-tui/dist/components/editor.js:1939-1950`). Thus there is no way for an extension to remove `@` or `#` through `triggerCharacters`, and multi-character trigger sequences are not supported.

Natural symbol triggers are boundary-sensitive. The trigger regex requires start-of-line or whitespace/CJK punctuation before the token, with some opening wrappers allowed, and then a trigger character plus an unquoted suffix (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:171-183`, shared boundary regex in `node_modules/@earendil-works/pi-tui/dist/utils.js:48-49`). A trigger character embedded in the middle of a word does not naturally open completion.

### When providers are consulted

The editor calls the provider in these situations:

1. Typing `/` at the start of the message/first line (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1001-1006`).
2. Typing one of the effective trigger characters when the text before the cursor matches the trigger-token pattern (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1007-1014`).
3. Typing alphanumerics, `.`, `-`, `_`, or CJK characters while already in a slash-command or symbol-trigger context (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1015-1027`).
4. Pressing Tab, either in slash-command-name context or as forced file completion (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1882-1899`).
5. Continuing to type, delete, or otherwise update an already-open completion menu (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1028-1031`, `node_modules/@earendil-works/pi-tui/dist/components/editor.js:1189-1205`, `node_modules/@earendil-works/pi-tui/dist/components/editor.js:2064-2068`).

Autocomplete requests are serialized and stale requests are discarded. Each new request increments a token, cancels any debounce timer, aborts the prior request, snapshots text and cursor position, and applies results only if the request id, abort state, full text, cursor line, and cursor column are still current (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1909-1937`, `node_modules/@earendil-works/pi-tui/dist/components/editor.js:1988-1993`). Natural attachment-like triggers have a 20 ms debounce; explicit Tab/forced requests do not (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:169`, `node_modules/@earendil-works/pi-tui/dist/components/editor.js:1951-1958`). Empty or null suggestions close the menu (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1959-1971`).

### Mid-line and multi-line behavior

**Mid-line completion works.** The editor inserts at the cursor rather than only at end-of-line (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:993-997`), and trigger detection evaluates only text before the cursor (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1007-1019`). The built-in `applyCompletion()` explicitly preserves the text after the cursor, with extra logic for quoted path completions (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:291-299`). A custom implementation must do likewise if it wants non-destructive mid-line insertion.

**The API is multi-line-capable, but built-in parsing is mostly current-line/first-line oriented.** Editor state is literally `lines`, `cursorLine`, and `cursorCol` (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:201-206`), and newline insertion is part of the editor (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:698-711`). Providers receive all lines and may return a modified line array plus a different `cursorLine` (`node_modules/@earendil-works/pi-tui/dist/autocomplete.d.ts:20-29`). However, `CombinedAutocompleteProvider` reads only `lines[cursorLine]` for its own parsing (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:213-216`), and slash menus are restricted to line 0 (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1816-1834`). Consequently, a shell-completion provider can inspect earlier lines to recognize a multi-line `!` command, but natural trigger detection still depends on the current line's trigger pattern; continuation lines often need explicit Tab unless another trigger-token is present.

### Built-in completion behavior

`CombinedAutocompleteProvider` handles, in order:

1. `@` file references, using fuzzy fd-backed file search (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:213-229`, `node_modules/@earendil-works/pi-tui/dist/autocomplete.js:610-679`);
2. slash command names and registered slash-command argument completions when the line starts with `/` (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:230-278`);
3. path-like prefixes or forced path extraction (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:279-289`, `node_modules/@earendil-works/pi-tui/dist/autocomplete.js:372-395`).

Its default `applyCompletion()`:

- replaces exactly `prefix.length` characters before the cursor,
- preserves text after the cursor,
- adds a trailing space after a completed slash-command name,
- treats `@` completions as file attachments and omits the trailing space for directories so path completion can continue,
- otherwise inserts file/argument values in the current line (`node_modules/@earendil-works/pi-tui/dist/autocomplete.js:291-357`).

When Enter confirms a slash-command-name completion, the editor may immediately submit the completed command; this behavior is deliberately limited to the command-name menu rather than path or argument menus (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:2022-2042`).

### What `CustomEditor` adds

`CustomEditor` extends the TUI `Editor`; it does not replace the autocomplete implementation. It adds application-level input routing: extension shortcuts first, autocomplete page keys, paste-image handling, interrupt/exit behavior, explicit history bindings, follow-up submit, registered app actions, and finally `super.handleInput(data)` for normal editor/autocomplete behavior (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-editor.js:62-132`). Its public surface exposes action handlers and dynamic escape/Ctrl+D/paste/shortcut hooks (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-editor.d.ts:8-29`).

When an extension calls `ctx.ui.setEditorComponent(factory)`, Pi creates the replacement editor, copies submit/change callbacks and current text into it, copies visual settings, injects the composed autocomplete provider if the editor supports `setAutocompleteProvider`, and — when the replacement quacks like `CustomEditor` — copies the default editor's app-level handlers and dynamic hooks (`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2400-2452`). This is why the docs tell extension authors to extend `CustomEditor` and forward unowned keys to `super.handleInput()` (`node_modules/@earendil-works/pi-coding-agent/docs/tui.md:52-56`; also `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:167-200`).

A custom editor is therefore unnecessary if the extension only needs completion logic. `ctx.ui.addAutocompleteProvider()` is the narrower integration point (`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:165-166`).

### Consumption-side observations from `pi-bash-tooljack-nu`

The reference extension currently demonstrates a different, more invasive pattern:

- `NuAutocompleteProvider` wraps a base provider, recognizes `#...` command tokens, delegates unmatched cases to the base provider, and customizes insertion for Nushell command completions (`pi-bash-tooljack-nu/src/index.ts:70-166`).
- `NuEditor` extends `CustomEditor` and overrides `setAutocompleteProvider()` so that whenever Pi injects the composed provider, the editor wraps it in `NuAutocompleteProvider` (`pi-bash-tooljack-nu/src/index.ts:168-172`).
- The extension installs that editor on `session_start` through `ctx.ui.setEditorComponent()` (`pi-bash-tooljack-nu/src/index.ts:404-408`).

Because `#` is already one of Pi's hard-coded editor trigger characters, this provider can be reached without the extension declaring `triggerCharacters` (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:169-171`, `pi-bash-tooljack-nu/src/index.ts:70-84`). That is incidental in current `1.8.0`; declaring trigger characters explicitly is still the documented extension pattern for custom triggers (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:3030-3045`).

## Answers for pi-completion-carapace

### (a) Does Pi need Bash installed?

**For Pi's built-in Bash execution on native Windows: yes.** Pi does not supply a bundled Bash fallback; it must discover Git Bash/Cygwin/MSYS2/legacy-WSL Bash or a configured `shellPath`, otherwise execution fails during shell resolution (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:131-164`). **On Unix-like systems: Bash itself is not strictly required because Pi can fall back to `sh`** (`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js:165-173`).

**For autocomplete: no.** Editor completion is generic text UI machinery and is independent of the Bash executable. Carapace can be invoked as a binary through `pi.exec("carapace", args, ...)`, which uses `spawn(..., { shell: false })` and therefore does not need Bash even on Windows (`node_modules/@earendil-works/pi-coding-agent/dist/core/exec.js:15-24`).

The direct answer to “if not, why not trigger autocomplete the same way?” is therefore:

> Bash installation and autocomplete triggering are separate concerns. Pi's editor does not natively treat `!` as an autocomplete trigger; it only interprets leading `!`/`!!` as a shell escape at submit time. But an extension can declare `!` as a custom autocomplete trigger because Pi's autocomplete filter does not reserve it. Completion can then inspect the `!`/`!!` prefix and call Carapace directly, without using Bash at all.

### (b) Can an extension ride Pi's execution path?

**Yes for Bash-compatible commands.** Return `{ operations }` from `user_bash`, wrapping `createLocalBashOperations()` when local Bash behavior is desired. Pi will still handle streaming, output processing, truncation, cancellation, display, and session recording (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:1093-1108`, `node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:6160-6180`).

**No general foreign-shell executor is exposed.** `createLocalBashOperations()` is Bash-specific; Nushell or another non-Bash shell still needs a custom `BashOperations.exec` implementation. For running the Carapace binary itself, prefer `pi.exec()` because it is direct `shell: false` process execution (`node_modules/@earendil-works/pi-coding-agent/dist/core/exec.js:20-24`).

### (c) Which trigger characters are free?

Technically, an extension may use any **single, non-whitespace character except `/`** as a custom trigger; duplicates are ignored and defaults cannot be removed (`node_modules/@earendil-works/pi-tui/dist/components/editor.js:1939-1950`). Semantic availability is narrower:

- `@` is already claimed by built-in file-reference completion.
- `/` is reserved/special-cased for slash commands and explicitly rejected as a custom trigger.
- `#` is already in the hard-coded trigger set and is Pi's documented/example extension trigger for issue completion, so it is not a clean private namespace.
- `!` is already meaningful as a shell escape at submit time but is **not claimed by autocomplete**. It is available as a custom trigger and is the natural choice for `pi-completion-carapace`.
- Other punctuation such as `$`, `%`, `^`, `&`, `*` is technically accepted, but there is no central conflict registry; multiple extensions can collide and composition order decides who sees the request first.

### (d) What the `AutocompleteProvider` contract allows and forbids

Allows:

- asynchronous suggestions with cancellation;
- inspection of the complete multi-line editor contents;
- completion mid-line, with text after the cursor preserved if the provider implements it that way;
- multi-line replacement and cursor movement, because `applyCompletion()` returns the full `lines` array and a new cursor line/column;
- custom natural single-character triggers such as `!` or `$`;
- fallback/delegation to the existing slash/path provider.

Forbids or does not provide:

- multi-character trigger sequences;
- `/` as an extension trigger;
- removal of the built-in `@`/`#` trigger characters;
- asynchronous `applyCompletion()`;
- exclusive ownership of a trigger character or a central conflict-resolution mechanism;
- automatic parsing of shell syntax, `!` semantics, or continuation-line structure — the provider must implement that itself;
- rich item metadata in the public item type beyond `value`, `label`, and `description` (extra JavaScript fields can be round-tripped by implementation, but they are not part of the declared contract).

For `pi-completion-carapace`, the narrowest viable design is therefore: register an autocomplete wrapper with `triggerCharacters: ["!"]`; recognize text whose first non-whitespace character on line 0 is `!` or `!!`; strip that prefix and complete the remaining shell command through Carapace; delegate all non-shell contexts to `current`; and implement custom `applyCompletion()` only if Carapace insertion semantics differ from Pi's default prefix replacement. Use Tab/`force` as an additional path for multi-line continuation positions where natural `!` triggering is not visible on the current line.
