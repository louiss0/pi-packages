# Research: Cross-platform launch-shell detection for auto profile selection

Date: 2026-12-27. Research for GitHub issue #24 in `louiss0/pi-packages`.
Local empirical probes were run on Windows 11 in Git Bash/Node `v26.14.0` on
2026-12-27. They are small samples from one machine, not cross-platform benchmarks.

Evidence labels used below:

- **[verified]** — directly stated by a primary source or reproduced in a local probe.
- **[inference]** — a conclusion drawn from verified facts; sound but not guaranteed.
- **[uncertain]** — insufficient primary evidence or platform coverage; do not depend on it.

## TL;DR

1. **Use process ancestry, not environment variables, as the only evidence that can select a
   profile in strict `auto` mode.** Node exposes only the immediate parent PID through
   `process.ppid`; names, command lines, and grandparents require OS-specific collection
   ([Node process docs](https://nodejs.org/api/process.html#processppid)).
2. **Implement the small collector locally.** Linux should read `/proc`; macOS and the Linux
   fallback should use POSIX-ish `ps`; Windows should use one PowerShell/CIM `Win32_Process`
   snapshot. Do not use `wmic` (deprecated/removed), `tasklist` (no documented parent PID),
   terminal variables, or `$SHELL` as selectors.
3. **Shell-specific environment variables are mostly non-evidence.** `NU_VERSION` is the one
   deliberately exported family signal, but it survives through nested shells and other child
   processes, so it is corroborating evidence only. `BASH_VERSION`, `ZSH_VERSION`, fish's
   version variables, and PowerShell's `$PSVersionTable` are shell-local or otherwise not
   dependable launch evidence.
4. **Recommended v1 rule:** exact-match supported executable names while walking at most six
   ancestor edges. Skip obvious command-mode shell wrappers (`bash -c`, `nu -c`,
   `powershell -Command`, etc.) and traverse a small allowlist of transparent shims/script
   shells. Stop/fail closed at opaque agents, editors, desktop launchers, or unknown launchers.
   The depth `6` is an engineering budget justified by observed/directly documented npm shim
   chains, not a platform guarantee.
5. **Windows detection is too slow to synchronously block picker opening.** On the probe
   machine, empty `powershell.exe -NoProfile -NonInteractive` startups were ~250–280 ms warm
   and ~396–712 ms in a colder/noisier first run; whole-table CIM queries for 288–289 processes
   were ~570–635 ms warm and up to ~1.71 s in that first run. Iterative per-ancestor CIM queries
   in one PowerShell process were ~1.1–1.3 s warm. Run one snapshot asynchronously once per Pi
   process, cache it, use a timeout, and fail empty.
6. **The picker contract remains simple:** explicit user setting wins before detection. In
   `auto`, a confident Bash/Nushell/PowerShell/zsh/fish result selects that profile even when
   history is empty. Any timeout, missing chain, unsupported shell, opaque boundary, conflicting
   evidence, or ambiguity produces the empty/actionable state. No freshness or sibling-history
   fallback.

---

## 1. What Node gives us, and what it does not

- **[verified]** `process.pid` is the current PID and `process.ppid` is the immediate parent's
  PID ([Node process docs](https://nodejs.org/api/process.html#processppid)). Node does not
  expose a portable parent-process name, command line, executable path, or ancestor walker.
- **[verified]** Environment inheritance gives no provenance. On Windows, a child process
  inherits its parent's environment block unless the creator supplies another block
  ([Microsoft Environment Variables](https://learn.microsoft.com/en-us/windows/win32/procthread/environment-variables)).
  POSIX likewise notes that standard variables can be added or changed by the user or any
  ancestor of the current process ([POSIX Environment Variables](https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap08.html)).
- **[inference]** `process.env` therefore answers “what did every ancestor choose to pass down?”
  rather than “which process launched me?”. It can corroborate or contradict structural process
  evidence, but it cannot independently satisfy the strict confidence rule.

Pi does not remove this platform work. The locally installed `@earendil-works/pi-coding-agent`
is `1.8.0`; its extension documentation says extensions run **inside the Pi process with the
same OS permissions** (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:7`).
Its documented `ExtensionContext` starts with UI, mode, UI availability, cwd, trust, and
session access rather than a launch-shell or process-ancestry object
(`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:1163-1181`). Therefore a Pi
extension sees the Pi process's own `process.ppid` and inherited environment; no documented
higher-level Pi API currently supplies the missing shell identity.

## 2. Platform process-ancestry mechanisms

Cross-platform permission expectation, **[inference]** from the platform rules below: detecting
the user's own interactive shell should not require root/administrator elevation, because the
relevant ancestors normally belong to the same user session. Protected system processes,
sandboxing, `hidepid`, PID namespaces, and cross-user launches can still truncate the chain.
The implementation must never request elevation for this feature; access failure is simply
inconclusive.

### 2.1 Windows

The viable no-native-compilation source is WMI/CIM's `Win32_Process` class. It exposes
`ProcessId`, `ParentProcessId`, `Name`, `ExecutablePath`, `CommandLine`, and `CreationDate`
([Microsoft Win32_Process](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process)).
`Get-CimInstance` can query local WMI through COM when no computer/session is supplied, and the
cmdlet is Windows-only ([Microsoft Get-CimInstance](https://learn.microsoft.com/en-us/powershell/module/cimcmdlets/get-ciminstance?view=powershell-7.6)).

Important caveats are explicit in Microsoft's `Win32_Process` documentation:

- process IDs are reused;
- `ParentProcessId` may name a terminated process;
- `ParentProcessId` may incorrectly name a newer process that reused the PID;
- `CreationDate` can be used to detect a supposed parent created after its child
  ([same Win32_Process page](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process)).

**[inference]** The collector should include `CreationDate` and treat a parent created after
the child as chain corruption/PID reuse, not as evidence.

`wmic` is not a viable implementation target. Microsoft says WMIC is deprecated as of Windows
10 21H1, is superseded by PowerShell for WMI, and is removed/not restorable in Windows 11 24H2+
starting in August 2026; WMI itself remains supported
([Microsoft WMIC](https://learn.microsoft.com/en-us/windows/win32/wmisdk/wmic)). This matches
the local machine: `wmic.exe` was not on `PATH`, while `powershell.exe` was.

`powershell.exe` (Windows PowerShell 5.1) is installed by default on Windows client 10+ and
Windows Server 2016+ ([Microsoft about_Windows_PowerShell_5.1](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_windows_powershell_5.1?view=powershell-5.1)).
PowerShell 7's `pwsh.exe` is a separate optional cross-platform product, so it must not be the
detector dependency ([Microsoft What is Windows PowerShell?](https://learn.microsoft.com/en-us/powershell/scripting/what-is-windows-powershell?view=powershell-7.5)).

`tasklist` is not sufficient: its documented output/filtering centers on image name and PID and
does not document a parent-PID column suitable for ancestry walking
([Microsoft tasklist](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/tasklist)).
Microsoft's general process documentation says Toolhelp `Process32First` can obtain a parent PID
([Process Handles and Identifiers](https://learn.microsoft.com/en-us/windows/win32/procthread/process-handles-and-identifiers)),
but calling that API from Node would require FFI/native code or another dependency. Under the
“no native compilation” constraint, PowerShell/CIM is the practical primary implementation.

#### Local Windows probe

Probe shape: Node `execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', …])`.
The timing includes process spawn and JSON serialization. Results after prior warm-up:

| probe                          |            measured times | notes                                              |
| ------------------------------ | ------------------------: | -------------------------------------------------- |
| PowerShell empty command       |    278.3, 254.0, 251.4 ms | process startup floor on this machine              |
| iterative ancestor CIM lookups | 1218.4, 1110.2, 1289.9 ms | multiple WMI queries inside one PowerShell process |
| one whole-table CIM snapshot   |    634.0, 569.1, 574.4 ms | 288 processes, ~251 KB JSON                        |

An earlier colder/noisier run of the same whole-table query measured 1683.7, 1710.6, 905.7,
and 1227.5 ms for ~259 KB; empty PowerShell startups in that run were 396.2–712.4 ms. Those
cold measurements motivate headroom but are not benchmarks. A separate warm whole-table
snapshot over 289 processes took 592.7 ms. 137 rows had null
`CommandLine`/`ExecutablePath`, but the null samples were system/boot processes (`System`,
`smss.exe`, `wininit.exe`, etc.); the user-owned chain of interest had populated fields.
**[inference]** Whole-table collection is preferable to repeated ancestor queries because it
uses one WMI query in one already-started PowerShell process. The output is large but small
compared with the process-startup cost.

The same probe produced this real agent-launched chain, shortened for readability:

```text
node.exe probe
<- bash.exe -c …           (tool execution wrapper)
<- bash.exe -c …           (nested wrapper)
<- bash.exe -c …           (Git Bash launcher wrapper)
<- devin.exe acp …         (agent)
<- devin.exe --resume …    (agent launcher)
<- powershell.exe -NoLogo -NoExit -EncodedCommand …
<- orca-terminal-host.exe  (terminal host)
```

This is direct empirical evidence that a child of “a shell” can actually be several shell
wrappers and an agent boundary away from the interactive terminal shell. It also shows why
`bash` in the chain must not automatically mean “the user's interactive Bash”.

### 2.2 Linux

Linux's preferred source is procfs:

- `/proc/<pid>/status` contains a `PPid:` field in a human-readable format
  ([proc_pid_status(5)](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html)).
- `/proc/<pid>/exe` is a symlink to the actual executable pathname, subject to ptrace access
  checks ([proc_pid_exe(5)](https://man7.org/linux/man-pages/man5/proc_pid_exe.5.html)).
- `/proc/<pid>/cmdline` is explicitly “the command line that the process wants you to see”;
  processes can modify it ([proc_pid_cmdline(5)](https://man7.org/linux/man-pages/man5/proc_pid_cmdline.5.html)).
- `/proc/<pid>/comm` can also be changed and is truncated to 16 bytes including NUL
  ([proc_pid_comm(5)](https://man7.org/linux/man-pages/man5/proc_pid_comm.5.html)). The five
  target executable names are shorter than that limit, so truncation is not material for them.
- `/proc` is only “commonly” mounted at `/proc`; `hidepid=1/2` can restrict or hide other
  users' process metadata ([proc(5)](https://man7.org/linux/man-pages/man5/proc.5.html)).
- If a parent dies, the child is reparented; `getppid()` then returns init or a subreaper, not
  the original creator ([getppid(2)](https://man7.org/linux/man-pages/man2/getppid.2.html)).
- PID namespaces isolate process ID spaces, and namespace PID 1 adopts orphans inside the
  namespace; if the parent is outside the caller's namespace, Linux `getppid()` can return 0
  ([pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html),
  [getppid(2)](https://man7.org/linux/man-pages/man2/getppid.2.html)).

**[inference]** Reading `/proc` directly from Node is the cheapest and most robust Linux v1:
no helper process, no shell parsing, and executable paths independent of mutable argv where
permissions permit. `/proc` absence, read failure, PID 0/1, or namespace truncation must fail
closed, then optionally try `ps` once.

### 2.3 macOS

macOS has no Linux-compatible procfs in the normal user environment. Apple's open-source `ps`
supports `-p` PID selection and `-o` output keywords including `pid`, `ppid`, `comm`, `args`,
and `command` ([Apple adv_cmds ps source](https://github.com/apple-oss-distributions/adv_cmds/blob/main/ps/ps.c),
[keyword table](https://github.com/apple-oss-distributions/adv_cmds/blob/main/ps/keyword.c)).
The POSIX `ps` specification also standardizes `-A` (all processes), `-p`, `-o`, `PPID`,
`comm`, and `args`, while warning that output is subject to privileges
([POSIX ps](https://pubs.opengroup.org/onlinepubs/9799919799/utilities/ps.html)).

Apple's `ps` manual is unusually explicit about command-line reliability: if arguments cannot
be located it falls back to bracketed command names; a process can change its arguments with
`setproctitle`; its reconstruction method is “inherently somewhat unreliable”; and `ucomm` is
the keyword that can be depended on ([Apple ps.1](https://github.com/apple-oss-distributions/adv_cmds/blob/main/ps/ps.1)).
POSIX similarly says it is unspecified whether `args` reflects initial or modified arguments
([POSIX ps](https://pubs.opengroup.org/onlinepubs/9799919799/utilities/ps.html)).

Apple does expose lower-level process APIs such as `proc_pidinfo`/`proc_pidpath`, but
`libproc.h` labels them private interfaces subject to change
([Apple xnu libproc.h](https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/libproc/libproc.h)).
They are not appropriate for a no-native-compilation Pi extension.

**[inference]** On macOS, use `ps` once to snapshot `pid/ppid/comm/args`, prefer `comm` or a
platform-specific dependable accounting name only as executable evidence, and use `args` only
to detect obvious wrapper flags. Treat command-line parsing as heuristic, never proof.

### 2.4 Shared `ps` fallback shape

A practical fallback is one invocation along these lines:

```sh
ps -A -w -o pid= -o ppid= -o comm= -o args=
```

then parse the first two integer fields and a whitespace-delimited `comm` token, treating the
rest as `args`. This is intentionally conservative rather than fully general: POSIX says only
`comm` and `args` may contain blanks, so arbitrary process names are not perfectly parseable in
this layout. For v1 that is acceptable because the supported executable names themselves are
single tokens (`bash`, `zsh`, `fish`, `nu`, `pwsh`, `powershell`). Unexpected shapes should be
ignored rather than guessed.

**[uncertain]** Exact spelling/width behavior of `-w`, repeated `-ww`, empty headers, and comma
vs repeated `-o` varies in implementation details despite the POSIX base. Integration tests on
macOS and Linux should pin the selected invocation on real systems.

## 3. Why ancestry is necessary but not sufficient

### 3.1 Shims and package managers insert processes

- **[verified]** npm package scripts are passed to `/bin/sh` on POSIX and `cmd.exe` on Windows
  unless `script-shell` is configured ([npm scripts docs](https://docs.npmjs.com/cli/v12/using-npm/scripts/)).
  pnpm documents the same default split: `cmd.exe` on Windows and `/bin/sh` elsewhere when
  `scriptShell` is unset ([pnpm run docs](https://pnpm.io/cli/run)).
- **[verified]** npm creates `.cmd` shims for package executables on Windows because symlinks
  are unsuitable there; the official `cmd-shim` README says Unix should use a symbolic link
  instead ([npm/cmd-shim README](https://github.com/npm/cmd-shim/)). The archived pnpm
  `cmd-shim` implementation likewise documents `.cmd` creation on Windows and PowerShell shim
  creation ([pnpm/cmd-shim README](https://github.com/pnpm/cmd-shim/)); current shim layout
  should be re-pinned during implementation because pnpm's repository layout has moved.
- **[verified locally]** The installed npm-global Pi shims are:
  - extensionless `pi`: a `/bin/sh` script ending in `exec node …/cli.js "$@"`, so the script
    process replaces itself with Node and does not remain an extra ancestor;
  - `pi.cmd`: a cmd script that invokes `node …/cli.js %*`, so `cmd.exe` can be an intermediate;
  - `pi.ps1`: a PowerShell script that invokes `node …/cli.js` in the current PowerShell host.
- **[inference]** Realistic Windows npm chains can be at least:

```text
pi node.exe <- cmd.exe shim <- interactive shell
pi node.exe <- cmd.exe /c package-script <- node.exe npm/pnpm <- interactive shell
```

The second shape already puts the user's shell at ancestor depth 4. Adding one wrapper/script
layer motivates a depth budget above 4. Six is a practical v1 cutoff, not a guarantee.

How often is the immediate parent already the interactive shell? There is no primary-source
population measurement, and this research does not invent one. For the simplest case — typing
`pi` into an interactive shell — it is structurally expected to be the shell. For documented
and locally observed npm/pnpm, cmd-shim, agent, editor-task, terminal-menu, and script paths,
it often is not. **[inference]** Ancestor walking is therefore necessary, but walking alone is
not sufficient for reliability: the walker must distinguish transparent launch machinery from
transient shell wrappers and opaque launchers, and must stop when the chain no longer supports
a strict answer.

### 3.2 A shell process can be a transient command wrapper

All five supported families have command/script modes:

- Bash `-c` reads commands from a string; Bash `-i` forces interactive mode; an interactive
  shell is normally one started without non-option arguments and without `-c` with terminal I/O
  ([Bash manual](https://git.savannah.gnu.org/cgit/bash.git/plain/doc/bash.1)).
- zsh `-c` executes its first argument as a command; `-i` forces interactive mode
  ([zsh Invocation](https://zsh.sourceforge.io/Doc/Release/Invocation.html)).
- fish `-c`/`--command` evaluates commands instead of reading the command line; `-i` means
  interactive ([fish invocation docs](https://fishshell.com/docs/current/cmds/fish.html)).
- Nushell `-c`/`--commands` runs code then exits, while `-e` executes code and enters the
  interactive shell; Nushell's own CLI source marks `-i` as interactive and `-c` as “run the
  given commands and then exit” ([Nushell scripts docs](https://www.nushell.sh/book/scripts.html),
  [Nushell command.rs](https://github.com/nushell/nushell/blob/main/src/command.rs)).
- PowerShell supports `-Command`, `-EncodedCommand`, `-File`, `-NonInteractive`, `-Interactive`,
  and `-NoExit` ([about_PowerShell_exe](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_powershell_exe?view=powershell-5.1),
  [about_Pwsh](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_pwsh?view=powershell-7.6)).

**[inference]** `bash -c 'pi'` launched from interactive zsh is evidence that a Bash process
exists, but not that Bash is the user's interactive launch shell. The detector should skip that
Bash wrapper and continue outward; if it finds interactive-looking zsh, zsh is the better
answer. If it finds only an editor/agent above the wrapper, strict mode should produce no
answer.

PowerShell's `-NoExit` is a special ambiguity: an initial `-Command` can bootstrap a process
and then leave an interactive host running. The local agent chain above contained exactly such a
`-NoExit … -EncodedCommand` PowerShell process. Therefore `-Command`/`-EncodedCommand` plus
`-NoExit` should be neutral/ambiguous rather than automatically noninteractive. `-File` and
command mode without `-NoExit` are negative wrapper evidence.

### 3.3 Launch context determines whether a shell answer exists at all

Expected behavior by launch path, largely **[inference]** from the process facts above:

| launch path                                                 | expected strict-auto result                                                                                                                                     |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| user types `pi` in interactive supported shell              | nearest shell is usually the parent: confident                                                                                                                  |
| same inside tmux/screen                                     | still usually confident for tmux because the pane shell spawns `pi`; tmux sits above the shell                                                                  |
| interactive zsh → interactive bash → `pi`                   | Bash wins: it is the nearest interactive shell and the actual shell context                                                                                     |
| interactive zsh runs `bash -c pi`                           | skip command-mode Bash; zsh can win if visible above it                                                                                                         |
| `npm run`/`pnpm run` script starts `pi`                     | traverse `/bin/sh -c` or `cmd.exe /c` plus the package-manager Node process when recognizable; otherwise fail                                                   |
| editor terminal user types `pi`                             | confident if the integrated terminal spawned a supported shell first                                                                                            |
| editor task/directly configured command starts `pi`         | no shell answer; if `sh -c`/`cmd /c` is merely the task wrapper, do not count it                                                                                |
| desktop launcher/start menu/start command/detached launcher | chain is absent, detached, or launcher-rooted: no confident answer                                                                                              |
| another agent starts `pi`                                   | fail closed at the agent boundary even if that agent itself was started by a shell                                                                              |
| Pi inside a shell inside a container/WSL instance           | can work when the shell is inside the same OS process namespace; direct container commands have no shell                                                        |
| Windows Pi launched from WSL/Linux interop                  | **[uncertain]** process forests and selected `WSLENV` propagation make cross-boundary ancestry unreliable; fail empty unless normal Windows ancestry is visible |

Microsoft documents bidirectional WSL interop: Windows processes can start Linux commands
through `wsl.exe`, and Linux shells can invoke Windows `.exe` files
([Microsoft WSL interop](https://learn.microsoft.com/en-us/windows/dev-environment/wsl-interop)).
That documentation establishes process launching and environment-sharing mechanisms, not a
single portable parent chain across the boundary. Hence the conservative table entry above.

The agent-boundary recommendation is a deliberate semantic rule, not an OS fact: transparent
shims exist only to execute a command, while an editor task or agent makes its own decision to
start Pi. Strict “launch shell” detection should not treat the agent's ancestral login shell as
Pi's launch shell.

### 3.4 Mutation, reparenting, and PID reuse are real false-positive sources

- Linux `/proc/<pid>/cmdline` and `comm` are mutable/controlled by the target process
  ([proc_pid_cmdline](https://man7.org/linux/man-pages/man5/proc_pid_cmdline.5.html),
  [proc_pid_comm](https://man7.org/linux/man-pages/man5/proc_pid_comm.5.html)).
- macOS `ps` says argv reconstruction is inherently somewhat unreliable, while accounting
  `ucomm` is more dependable ([Apple ps.1](https://github.com/apple-oss-distributions/adv_cmds/blob/main/ps/ps.1)).
- Windows explicitly documents parent PID reuse and stale parent IDs ([Win32_Process](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process)).
- Unix orphaned processes can be reparented, erasing the original creator chain ([getppid(2)](https://man7.org/linux/man-pages/man2/getppid.2.html)).

**[inference]** Executable identity should prefer `/proc/<pid>/exe` on Linux and executable
image/path/name fields elsewhere; argv0/`args` should only classify wrappers. Never use
substring matching. Exact basename matching avoids false positives such as `fisher` for fish,
`bashful` for Bash, or an unrelated binary containing `nu`/`zsh`. It cannot avoid a deliberate
or accidental copy/renamed binary with the same basename; that residual impersonation risk is
accepted in v1 because there is no portable trustworthy provenance signal. This matters because
Microsoft's `inshellisense` currently uses substring-style `name.includes(shell)` matching
([inshellisense shell.ts](https://github.com/microsoft/inshellisense/blob/main/src/utils/shell.ts));
do not copy that part.

## 4. Shell-specific environment and startup artifacts

### 4.1 Signal inventory

| variable/artifact                               | what primary evidence says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | v1 use                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `SHELL`                                         | POSIX defines it as the pathname of the user's **preferred** command interpreter, not the process that launched the current child ([POSIX ch. 8](https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap08.html)). It can be inherited and changed by ancestors. Windows has no equivalent standard.                                                                                                                                                                                                            | corroborate only; never select                           |
| `SHLVL`                                         | Bash increments it per shell instance and it is commonly exported; it says nesting depth, not shell family ([Bash manual](https://git.savannah.gnu.org/cgit/bash.git/plain/doc/bash.1)).                                                                                                                                                                                                                                                                                                                                  | diagnostics only                                         |
| `BASH_VERSION`                                  | Bash sets it as a shell variable; exported child environments consist of initial exported environment plus explicit `export` additions, not every shell variable ([Bash manual](https://git.savannah.gnu.org/cgit/bash.git/plain/doc/bash.1)). Local probe below confirmed it was not exported by default.                                                                                                                                                                                                                | normally absent; even if user-exported, corroborate only |
| `ZSH_VERSION`                                   | zsh automatically sets it, but zsh parameters become child environment variables only when given the exported attribute ([zsh Parameters](https://zsh.sourceforge.io/Doc/Release/Parameters.html)). zsh source initializes it with ordinary `setsparam` while separately updating exported `SHLVL` ([zsh params.c](https://github.com/zsh-users/zsh/blob/master/Src/params.c)).                                                                                                                                           | normally absent; corroborate only if present             |
| fish `version`/`FISH_VERSION`                   | fish variables reach external commands only when exported; new unset variables are not exported by default ([fish language](https://fishshell.com/docs/current/language.html), [fish set](https://fishshell.com/docs/current/cmds/set.html)). Fish source initializes `version` and `FISH_VERSION` with global (not global-exported) mode, while nearby `SHLVL` initialization explicitly uses global-exported mode ([fish environment.rs](https://github.com/fish-shell/fish-shell/blob/master/src/env/environment.rs)). | normally absent; corroborate only if present             |
| `NU_VERSION`                                    | Nushell documents it as an environment variable exported to child processes ([Nushell Special Variables](https://www.nushell.sh/book/special_variables.html)). The original Nushell PR explicitly says the purpose is for a child to discover that it was launched from Nushell ([nushell PR #10177](https://github.com/nushell/nushell/pull/10177)).                                                                                                                                                                     | strongest env corroboration, never standalone            |
| `$PSVersionTable` / `$PSVersionTable.PSEdition` | automatic PowerShell variables created/maintained by PowerShell ([about_Automatic_Variables](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_automatic_variables?view=powershell-7.6)); environment variables are a separate string-only mechanism inherited by children ([about_Environment_Variables](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_environment_variables?view=powershell-7.6)).                                  | not available to Node as evidence                        |
| `PSModulePath`                                  | listed as a PowerShell environment variable, but it is also machine/user environment state. Local probe: present in a plain Git Bash/Node process with no PowerShell parent.                                                                                                                                                                                                                                                                                                                                              | no evidential value for launch shell                     |
| `PSExecutionPolicyPreference`                   | exists only when a process/session execution policy is set and is inherited by children ([about_Environment_Variables](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_environment_variables?view=powershell-7.6), [Set-ExecutionPolicy](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/set-executionpolicy?view=powershell-7.6)).                                                                                                           | rare weak corroboration only                             |
| prompt/history files/startup files              | presence of `.bashrc`, `.zshrc`, fish config, Nu config, or PowerShell profile proves installation/configuration, not the launching process                                                                                                                                                                                                                                                                                                                                                                               | no use                                                   |

`NU_VERSION` also has forward-compatibility risk: Nushell has an open discussion/issue about
avoiding this kind of environment pollution ([nushell#15533](https://github.com/nushell/nushell/issues/15533)).
That is another reason not to make it a required signal even though current documentation says
it is intentionally exported.

### 4.2 Local export probes

Bash probe:

```text
inside shell vars: BASH_VERSION=5.2.37(1)-release SHLVL=2 SHELL=/usr/bin/bash
exported environment visible to child commands: SHLVL=2
```

So the interactive Bash process had `BASH_VERSION` and a `SHELL` shell variable, but neither
appeared in the child environment; `SHLVL` did. This is a local empirical confirmation of the
export distinction, not a claim that Bash can never export them if a user does so manually.

Nushell probe (`nu -c … node …`, Nu 0.108.0):

```json
{ "NU_VERSION": "0.108.0", "SHLVL": "1" }
```

PowerShell probe (`powershell.exe -NoProfile … node …`):

```json
{ "PSModulePath": true, "SHLVL": "1" }
```

`$PSVersionTable` existed as a PowerShell automatic variable, but there was no corresponding
`PSVersionTable` environment variable in the Node child. `PSModulePath` was present both there
and in unrelated Git Bash/Node processes, so it is installation/session state, not launch proof.

### 4.3 The central stale-inheritance failure

Because `NU_VERSION` is intentionally exported, this chain is realistic:

```text
interactive nu -> interactive bash -> pi
```

Pi still sees `NU_VERSION`, yet Bash is the nearest interactive launch shell. The same applies
when Nu launches an editor or agent which later launches Pi. Therefore even the best
shell-specific env var must not override process structure. Conversely, when process structure
already identifies Nu, matching `NU_VERSION` is useful corroboration and a version sanity check.

## 5. Terminal identification variables do not identify shells

- Windows Terminal inserts `WT_SESSION` and `WT_PROFILE_ID` into the environment of the spawned
  client connection and explicitly adds both names to `WSLENV` so they can cross the
  Windows/WSL boundary ([microsoft/terminal ConptyConnection.cpp](https://github.com/microsoft/terminal/blob/master/src/cascadia/TerminalConnection/ConptyConnection.cpp)).
  `WT_SESSION` identifies a terminal connection/session and `WT_PROFILE_ID` a profile GUID; it
  does not encode `bash`, `pwsh`, or any other shell. The profile GUID also is not a stable
  cross-machine shell mapping. There is an open Windows Terminal issue reporting that these
  variables can be absent when Terminal is used as the default terminal host
  ([microsoft/terminal#13006](https://github.com/microsoft/terminal/issues/13006)).
- WezTerm documents `$WEZTERM_PANE` as a pane identifier used to target CLI operations
  ([WezTerm CLI docs](https://wezterm.org/cli/cli/index.html)); project discussion/source says
  `TERM_PROGRAM=WezTerm` identifies WezTerm ([wezterm discussion](https://github.com/wezterm/wezterm/discussions/4163)).
- tmux passes `TMUX_PANE` to pane children, uses `TMUX` to locate the server/socket, and sets
  pane `SHELL` from the configured pane shell ([tmux manual](https://github.com/tmux/tmux/blob/master/tmux.1),
  [tmux spawn.c](https://github.com/tmux/tmux/blob/master/spawn.c)). These are multiplexer/pane
  facts, not independent proof of the current shell after the user starts a nested shell.
- GNU screen similarly creates windows containing a shell or specified command and sends input
  to the program running in the current window ([screen(1)](https://man7.org/linux/man-pages/man1/screen.1.html)).
  Thus multiplexer presence does not replace process ancestry, but a shell below the multiplexer
  can still be the true launcher.
- Apple documents that child processes launched from a shell inherit much of that shell's
  exported environment ([Apple Terminal guide](https://support.apple.com/guide/terminal/use-environment-variables-apd382cc5fa-4f58-4449-b20a-41c53c006f8f/mac)).
  Thus `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `TERM_SESSION_ID`, etc. are inherited terminal
  context, not live shell identity.

**[inference]** Terminal variables can help diagnostics (“inside Windows Terminal/WezTerm/tmux/
editor-like terminal”) and may explain missing or proxied ancestry, but they add zero shell-family
confidence. They must not affect profile selection.

## 6. Practical evidence ranking and confidence threshold

### Evidence classes, strongest to weakest

1. **Executable ancestry evidence** — an exact supported executable basename appears in the
   creator chain, preferably from `/proc/<pid>/exe`, Windows `ExecutablePath`/`Name`, or macOS
   accounting/command fields. Strongest when near the Pi process and when intervening processes
   are known transparent launch machinery.
2. **Invocation-shape evidence** — command-line flags showing command mode (`-c`, `--command`,
   `-Command`, `-File`) or interactive continuation (`-NoExit`, Nu `-e`). This does not prove
   user interactivity; it mainly rejects transient wrappers.
3. **Corroborating shell-specific environment** — especially matching `NU_VERSION`; weak matches
   for `SHELL` or user-exported shell-version variables. Never sufficient alone.
4. **Terminal context** — diagnostic only.
5. **Installation/default-shell state** — `SHELL`, login-shell database, available executables,
   shell startup/history files. None of these answer the launch question.

A controlling-terminal field (`ps`'s standardized `tty` format) was considered and rejected as
v1 selection evidence. POSIX defines it as the process's controlling terminal, if any
([POSIX ps](https://pubs.opengroup.org/onlinepubs/9799919799/utilities/ps.html)), but package
scripts, editor tasks, and command wrappers commonly inherit the same terminal as the user's
shell. It therefore cannot distinguish the persistent interactive shell from a transient wrapper;
it is at most diagnostic corroboration and is not portable enough to be a Windows requirement.

### Recommended categorical threshold

`auto` may select a profile only at **confident** level:

- exact basename match for one of `bash`, `nu`, `pwsh`, `powershell`, `zsh`, `fish`
  (case-insensitive only on Windows; strip a trailing `.exe` there);
- within six ancestor edges of the Pi process;
- no PID-cycle or parent-created-after-child anomaly;
- no opaque launcher/editor/agent/desktop boundary before the selected shell;
- no positive evidence that this shell instance is merely a transient command wrapper;
- nearest surviving non-wrapper supported shell wins.

“Confident” here is structural confidence, not proof that a human typed the command. The OS does
not expose user intent. The rule assumes that a live supported shell process without command-mode
evidence is the relevant interactive shell, while visible command-mode shells are wrappers.
That assumption is why negative wrapper evidence is required but positive interactivity evidence
is not.

Everything else is inconclusive and produces the empty/actionable state. In particular,
inconclusive includes: only env evidence, only terminal evidence, an unsupported shell, a chain
that ends at init/system/launcher, an agent boundary, a shell deeper than six edges, multiple
contradictory signals without process evidence, collector timeout, or unreadable process data.

**[inference]** Command-line absence should not by itself reject an otherwise exact same-user
shell ancestor. If it were required, permission/sandbox quirks would create false negatives.
But visible negative evidence (`-c`, script file, `-File`) must win over the executable name.

### Transparent vs opaque intermediates

Recommended v1 transparent allowlist:

- command-mode unsupported script shells: `sh`/`dash` with `-c`, `cmd.exe` with `/c`
  (case-insensitive switch matching on Windows);
- npm/pnpm package-manager processes: exact `npm`/`pnpm` executables where platforms expose
  them, or Node processes whose command line recognizably contains the npm/pnpm CLI/shim
  implementation;
- npm/pnpm `.cmd` shim processes as represented by `cmd.exe` command lines invoking the target
  shim;
- command-mode supported shell wrappers, which are skipped rather than accepted.

Everything else is opaque for v1: editors, agents, desktop launchers, terminal hosts, `python`,
`node` running an unrecognized script, custom launcher binaries, `tmux`/`screen` _when reached
before any supported shell_, systemd/init, `explorer.exe`, and unknown executables. Usually the
shell is below tmux (`pi <- shell <- tmux`), so tmux need not be traversed in the successful
case. Requiring a large transparent-wrapper taxonomy would create false confidence; fail closed.

### Exact executable mapping

| normalized executable basename | profile family |
| ------------------------------ | -------------- |
| `bash`                         | Bash           |
| `nu`                           | Nushell        |
| `pwsh`                         | PowerShell     |
| `powershell`                   | PowerShell     |
| `zsh`                          | zsh            |
| `fish`                         | fish           |

Normalize a single leading `-` away only when the candidate name came from argv0/`comm`-style
data, because Unix login shells conventionally use `-bash`/`-zsh`-style argv0
([Bash manual](https://git.savannah.gnu.org/cgit/bash.git/plain/doc/bash.1)). Do not strip
hyphens from real executable-path basenames. Preserve `pwsh` vs `powershell` as diagnostic
metadata, but they resolve to the same v1 PowerShell family. Do not treat `sh` as Bash even
when `/bin/sh` is a Bash symlink; shell behavior/profile compatibility is invocation-dependent,
and strictness favors no answer.

Windows `bash.exe` needs implementation-aware handling. Microsoft lists the original WSL
`bash` command syntax as deprecated/replaced by `wsl.exe`
([Microsoft WSL basic commands](https://learn.microsoft.com/en-us/windows/wsl/basic-commands));
such a Windows launcher is not itself the interactive Linux Bash process even though its image
name is `bash.exe`. Git Bash/MSYS/Cygwin paths can represent real Windows Bash processes.
**[inference]** On Windows, do not accept a bare `bash.exe` name without considering
`ExecutablePath`; treat a legacy system-directory WSL launcher as a wrapper/opaque boundary
unless future evidence proves a better rule. Pin this with fixtures rather than guessing from
`Name` alone.

## 7. Windows implementation recommendation

### Query strategy

Use one asynchronous child process:

```text
powershell.exe
  -NoProfile
  -NonInteractive
  -Command <small CIM query emitting JSON>
```

`-NoProfile` avoids user profile loading and `-NonInteractive` prevents prompts
([about_PowerShell_exe](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_powershell_exe?view=powershell-5.1)).
Query `Win32_Process` once and select only:

```text
ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate
```

Then build a PID map in Node and walk from `process.ppid`. This design uses one PowerShell
startup and one WMI query. It avoids repeated WMI round trips; even within a single helper
PowerShell process, iterative per-ancestor CIM lookups measured roughly 2× slower locally.

Passing a numeric PID is not injection-sensitive, but `-EncodedCommand` can still simplify
quoting. PowerShell documents it as a Base64 encoded command form in the same CLI documentation
cited above. Either transport is acceptable if pinned by tests; do not concatenate untrusted
strings. If script logic needs a loop variable, do not assign `$pid`: it is PowerShell's
read-only automatic current-process-ID variable. The first local iterative probe failed that
way; use a distinct name such as `$targetPid` (`about_Automatic_Variables`, cited in section 4).

### Timeout/cache/latency behavior

- Run detection asynchronously once per Pi process, preferably at extension initialization or
  when the completion feature first initializes — not in a synchronous picker keypath.
- Spawn with `windowsHide: true` (as the probe did) so the helper cannot flash a console window.
- Treat process command lines as sensitive local data: parse them in memory, retain only the
  classification/debug metadata needed for diagnostics, and never log the raw whole-table JSON.
- Cache the result permanently for the process. Ancestry at launch is historical; rescanning
  cannot make it fresher and reparenting can make it less accurate.
- Recommended timeout: 2 seconds. This is an engineering budget informed by the local worst
  observed whole-table query (~1.7 s in an earlier colder run; ~0.57–0.63 s warm), not a general
  platform percentile. On timeout, kill/ignore the helper and return inconclusive.
- Never block typing or picker interaction for the full timeout. If detection is still pending,
  show the same actionable empty state or a non-blocking “detecting shell” diagnostic; once the
  cached result lands it can be used for the next picker open.
- If `powershell.exe` is missing, CIM errors, output is invalid JSON, or required fields are
  absent, return inconclusive. Do not retry with `wmic`.

### What not to use on Windows

- `wmic`: deprecated/removed ([Microsoft WMIC](https://learn.microsoft.com/en-us/windows/win32/wmisdk/wmic)).
- `tasklist`: no documented parent PID column/relationship data ([Microsoft tasklist](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/tasklist)).
- Native Toolhelp/COM/WMI FFI: conflicts with the no-native-compilation constraint and expands
  packaging/security surface.
- `pwsh.exe` as detector dependency: optional product; use inbox `powershell.exe` instead.

## 8. macOS/Linux implementation recommendation

### Linux fast path

1. Start at `process.ppid`.
2. For each PID, read `/proc/<pid>/status` for `Name`/`PPid`, try `readlink /proc/<pid>/exe`,
   and read `/proc/<pid>/cmdline` when accessible.
3. Normalize the executable path basename; use argv only for wrapper classification.
4. Stop at depth 6, PID 0/1, a cycle, missing/inaccessible proc entries, or an opaque boundary.
5. Fall back once to the `ps` snapshot only if `/proc` is absent/unusable, not merely because no
   supported shell was found.

Use async filesystem APIs or a bounded synchronous fast path at initialization. This should be
far cheaper than spawning a process, but no local Linux measurements were available here —
**[uncertain]**, benchmark in implementation.

### macOS and Linux `ps` fallback

Use one `ps` process, not one per level. A candidate invocation is:

```sh
ps -A -w -o pid= -o ppid= -o comm= -o args=
```

Parse defensively, cache the table, and walk it exactly like the Windows table. On macOS, test
whether `ucomm` provides better executable identity than argv-derived `comm`; Apple's manual
says `ucomm` is dependable but `args` reconstruction is inherently unreliable
([Apple ps.1](https://github.com/apple-oss-distributions/adv_cmds/blob/main/ps/ps.1)).
Because `ucomm` is not POSIX-standard, keep it behind a macOS-specific collector rather than in
the shared parser contract.

Do not use `lsof`; it is not universal, is primarily an open-file tool, and offers no advantage
for parent/executable ancestry.

## 9. Existing npm/package prior art

- `ps-list` is cross-platform and returns `ppid`, but its README says Windows lacks `cmd`,
  `path`, `startTime`, and other fields, Windows ARM64 is unsupported, and Windows uses the
  bundled native `fastlist` executable ([ps-list README](https://github.com/sindresorhus/ps-list/),
  [fastlist README](https://github.com/MarkTiedemann/fastlist)). Missing command lines prevent
  wrapper classification, and bundling a native exe is undesirable for this package constraint.
- `pidtree` returns child/descendant PID lists rather than launch-shell executable evidence.
  Its current implementation history keeps a Windows `wmic -> PowerShell` fallback
  ([pidtree PR #40](https://github.com/simonepri/pidtree/pull/40)); since `wmic` is removed on
  current Windows, it does not remove the PowerShell cost or provide shell semantics.
- `find-process` can look up PID/name information across macOS/Linux/Windows
  ([find-process README](https://github.com/yibn2008/find-process/)), and Microsoft's
  `inshellisense` uses it for parent lookup. However inshellisense had to add a defensive
  try/catch for a `find-process` undefined-object bug in this exact heuristic path
  ([inshellisense PR #272](https://github.com/microsoft/inshellisense/pull/272)).
- `inshellisense` is useful prior art but not a model to copy: it checks env vars first,
  `$SHELL` second, only the immediate parent last, and uses substring matching
  ([inshellisense shell.ts](https://github.com/microsoft/inshellisense/blob/main/src/utils/shell.ts)).
  Those priorities are exactly backwards for strict launch-shell detection because most shell
  version variables are not reliably exported and `$SHELL` is a preference variable.

**[inference]** No small npm package credibly solves the semantic problem. A local collector is
small enough, avoids native binaries and stale dependencies, and lets tests pin the confidence
rules. Packages can inspire parsers but should not be v1 dependencies.

## 10. Recommended v1 algorithm for `pi-completion-carapace`

### Pseudocode

```ts
function detectLaunchShell(env, platformCollector): Detection {
  // Only called when setting === 'auto'. Explicit setting is resolved before this.

  const table = await platformCollector.collectWithTimeout(); // one snapshot/procfs walk
  if (!table.ok) return inconclusive(table.error);

  const start = process.ppid;
  const seen = new Set();

  for (let depth = 1, pid = start; pid && depth <= 6; depth++) {
    if (seen.has(pid)) return inconclusive('pid-cycle');
    seen.add(pid);

    const p = table.get(pid);
    if (!p) return inconclusive('missing-ancestor');
    if (parentCreatedAfterChild(p, table)) return inconclusive('pid-reuse-anomaly');

    const shell = exactSupportedShellName(p);
    if (shell) {
      if (isObviousCommandWrapper(shell, p)) {
        pid = p.ppid;
        continue; // bash -c / nu -c / sh-like wrapper: keep looking outward
      }
      return confident({
        family: shell.family,
        executable: shell.executable,
        depth,
        corroboratedByNuVersion: shell.family === 'nushell' && !!env.NU_VERSION,
      });
    }

    if (isRecognizedTransparentShim(p)) {
      pid = p.ppid;
      continue;
    }

    // Includes interactive unsupported shells, editors, agents, desktop launchers,
    // terminal hosts, unknown script interpreters, init/system processes.
    return inconclusive('opaque-or-unsupported-boundary', {pid, name: p.name});
  }

  return inconclusive('depth-limit');
}
```

The real implementation should separate pure classification from collectors:

```ts
classifyAncestorChain(rows, env) -> Confident | Inconclusive
collectWindowsProcesses() -> rows
collectLinuxProcfs() -> rows
collectPsSnapshot(platform) -> rows
```

This makes fixture testing deterministic and avoids mocking process spawning for most tests.

### Suggested wrapper classification

- Negative command-mode markers:
  - Bash/zsh/fish: exact argv option `-c`, `--command`, or obvious script operand.
  - Nu: `-c`/`--commands`; treat `-e` as potentially interactive.
  - PowerShell: `-Command`/`-c`, `-EncodedCommand`, `-CommandWithArgs`, `-File`/`-f`, or an
    obvious positional script operand when `-NoExit` is absent. `-NonInteractive` is negative.
    `-NoExit`/`-Interactive` makes the shape ambiguous-neutral. Parameters are case-insensitive;
    `pwsh` documents `-c`, `-f`, and `-cwa` aliases in the same `about_Pwsh` page cited above,
    and documents `File` as the default parameter when values are present without parameters.
- Positive but not required evidence: argv0 beginning with `-` for login Bash/zsh, or no
  command/script arguments at all.
- Parse only enough argv to recognize these cases. Missing command-line data is neutral, but
  malformed present data is not: if the collector has a command line that the platform-specific
  lexer cannot parse, prefer inconclusive over guessing. Visible negative evidence always wins.

PowerShell's native-option lexer needs extra conservatism. In a local Windows PowerShell 5.1
probe, `-c`, `-comm`, abbreviated `-NoE`, and slash-prefixed `/c` were all accepted; `-co` and
`-com` also executed command text. Those abbreviated forms are implementation observations, not
a documented stable contract. Therefore v1 should normalize case and `-`/`/` prefixes, handle
the documented aliases exactly, conservatively recognize unambiguous command/file prefixes, and
pin the behavior with fixtures rather than doing substring matching inside arbitrary arguments.

This is a heuristic, not a formal guarantee. The strict failure mode is therefore intentionally
biased toward false negatives (empty picker) rather than false positives (wrong shell history).

## 11. Test and fixture plan

### Pure classifier fixtures

Represent each chain youngest-first as `{pid, ppid, name, exe, cmd, creationDate}` rows.

Minimum cases:

1. `node <- bash`: selects Bash.
2. `node <- zsh`: selects zsh.
3. `node <- fish`: selects fish.
4. `node <- nu`, `NU_VERSION` present: selects Nushell and records corroboration.
5. `node <- pwsh.exe`: selects PowerShell, variant `pwsh`.
6. `node <- powershell.exe`: selects PowerShell, variant `powershell`.
7. `node <- bash -c … <- zsh`: selects zsh, proving transient Bash is skipped.
8. `node <- sh -c … <- node npm-cli.js <- zsh`: selects zsh.
9. `node <- cmd.exe /c pi.cmd <- pwsh.exe`: selects PowerShell.
10. `node <- cmd.exe /c package-script <- node npm-cli <- powershell.exe`: selects PowerShell.
11. `node <- bash -c … <- editor.exe <- zsh`: inconclusive at editor boundary.
12. `node <- agent.exe <- bash`: inconclusive at agent boundary.
13. `node <- explorer.exe` / `node <- systemd`: inconclusive.
14. `node <- bash` with `SHELL=/bin/zsh`: Bash wins over stale preference.
15. `node <- bash` with `NU_VERSION` inherited: Bash wins over stale Nu signal.
16. `node <- ???`, only `NU_VERSION`/`SHELL` present: inconclusive.
17. `node <- interactive cmd.exe`: inconclusive because cmd is unsupported, not fallback to env.
18. PID cycle and parent-created-after-child rows: inconclusive.
19. Exact-name tests: `fisher`, `bashful`, `nunit`, `zsh-wrapper` do not match as shells.
20. `.exe` stripping/case-insensitivity applies only to Windows fixtures.
21. Windows Git Bash/MSYS Bash and legacy system-directory WSL `bash.exe` are separate fixtures;
    only the former may be accepted under the implementation-aware rule above.
22. A shell at depth 6 can pass; depth 7 must fail. This pins the chosen budget intentionally.
23. Missing command line but exact same-user `bash` parent: still confident.
24. PowerShell `-Command` without `-NoExit` is skipped; `-Command` with `-NoExit` is
    ambiguous-neutral and pinned by an explicit product decision/test.
25. Nu `-c` is skipped; Nu `-e` is not automatically treated as transient.
26. argv0-style `-zsh`/`-bash` normalizes to zsh/Bash, while a real executable basename containing
    a leading hyphen is not blindly trusted.
27. PowerShell case/alias/prefix fixtures cover `-Command`, `-c`, `/c`, `-File`, `-f`,
    `-CommandWithArgs`/`-cwa`, malformed quoting, and command-like text inside quoted arguments.

### Collector tests

- Linux: fixture `/proc` trees for normal, hidepid-like unreadable, namespace-truncated,
  zombie/empty-cmdline, and missing-exe cases.
- macOS/Linux `ps`: fixture stdout with spaces in args, empty headers, truncated lines, missing
  rows, and the five target shells.
- Windows: fixture CIM JSON with null command lines, PID reuse dates, `.exe` case variants,
  npm/cmd-shim chains, and malformed/nonzero PowerShell results.
- Verify exactly one collector invocation per Pi process and permanent caching.
- Verify timeout/kill behavior returns inconclusive and does not surface a raw exception.
- Verify explicit user profile setting bypasses detection completely.
- Verify strict auto behavior in picker integration:
  - confident supported shell + empty history -> that shell is selected;
  - inconclusive + nonempty other-shell history -> empty/actionable state, no freshness fallback;
  - detection error -> same actionable state.

## 12. Remaining uncertainty and deliberate non-goals

- **[uncertain]** The six-edge budget has not been measured across real npm/pnpm/editor/agent
  installations on macOS and Linux. It is justified by documented/default script shells plus
  observed shim depth, but should be revisited with telemetry or broader fixtures.
- **[uncertain]** Windows PowerShell startup cost varies widely with antivirus, system load,
  first-run .NET/PowerShell initialization, and machine speed. The local measurements justify
  async design, not a universal latency claim.
- **[uncertain]** The exact parent structure of Windows processes launched through WSL interop
  is not established by the cited public docs. Treat cross-boundary detection as unsupported.
- **[uncertain]** Screen/tmux variants, remote SSH, nested containers, and IDE launchers have
  diverse process shapes. The boundary rule is deliberately conservative; expanding the
  transparent allowlist should require new primary evidence or empirical fixtures.
- Deliberate non-goals for v1: detecting the user's default/login shell, inspecting shell
  history freshness, reading terminal settings files, mapping terminal profile GUIDs to shell
  commands, supporting cmd/xonsh/elvish, and continuing detection across opaque agents.

## Issue #24 coverage map

1. Platform ancestry data, permissions, and portability: sections 1–2, 7–8.
2. Immediate parent vs wrappers and ancestor-walking reliability: sections 3.1–3.4.
3. Shell-specific versus inherited/stale environment and terminal variables: sections 4–5.
4. Unambiguous identification of Bash, Nushell, PowerShell, zsh, and fish: section 6,
   especially exact executable mapping and wrapper classification.
5. False positives/negatives across nested shells, desktop launchers, IDE tasks, terminal menus,
   tmux/screen, agents, WSL, and containers: sections 3.3–3.4, 6, and 12.
6. Runtime cost and picker-open latency: sections 2.1, 7, and 8.
7. Existing npm packages versus local implementation: section 9.

## Bottom line for issue #24

A small local implementation is feasible and is the right v1 shape. The strict `auto` model is
defensible if confidence means **exact supported executable ancestry after wrapper-aware
normalization**, not merely environment presence. Linux can be fast through `/proc`; macOS
requires one `ps`; Windows requires one asynchronous PowerShell/CIM snapshot and must tolerate
failure. Environment and terminal variables should be diagnostics/corroboration only. This
satisfies the requirement that a confident launch shell be used even with empty history while
all weak or ambiguous cases remain empty/actionable.
