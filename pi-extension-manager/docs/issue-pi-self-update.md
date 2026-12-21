# Pi self-update: confirmed at startup, applied immediately

## Summary

`pi-extension-manager` gains a consent-based update flow for the Pi
installation itself. Pi already ships the full self-update mechanism
(`pi update`: install-method detection, managed-release staging, Windows
native-module quarantine, release locking, smoke tests) but nothing ever
invokes it from a consent-aware surface — interactive startup only notifies.
This feature closes that gap without reimplementing any of Pi's machinery.

This is a post-slice-1 feature. Pi is not a managed package, so the managed
package lifecycle, trust review, and the update monitor's check-and-notify
posture are all unaffected.

Decision record: `pi-extension-manager/docs/adr/0005-pi-self-update-is-confirmed-at-startup-and-applied-immediately.md`
Vocabulary: `pi-extension-manager/GLOSSARY.md` (Pi self-update)

## Agreed behavior

1. **Preference enabled by default** in the shared settings store, with
   `/extmgr` command surface to enable/disable. Disabling means never being
   asked and never being updated — the complete opt-out.
2. **Daily check, interactive sessions only**: at session start, at most once
   per day, query `https://pi.dev/api/latest-version` (same endpoint Pi
   uses). Respect `PI_OFFLINE` and `PI_SKIP_VERSION_CHECK`. Print/RPC
   sessions never check, are never asked, and never update.
3. **The user is always asked**: when a newer same-package release exists, a
   confirmation dialog asks whether to update now. Consent is never recorded
   as state — every update requires its own yes.
4. **Yes applies immediately**: a detached `pi update` process starts in the
   background with output to a log file. The running session continues on its
   in-memory version; the update applies to future launches, exactly as if
   the user had run `pi update` in another terminal.
5. **No means not today**: refusal or dismissal does nothing until the next
   daily check. There is no skip-this-version memory.
6. **Same-package guard**: the prompt only appears for
   `@earendil-works/pi-coding-agent` at a semver-newer version. If the API
   reports a different package name (Pi's migration mechanism), the flow is
   notify-only: run `pi update` manually. Automation never follows a
   package-name redirect.
7. **In-flight suppression**: an update already running suppresses duplicate
   prompts for the same version.
8. **Report at next launch**: the next interactive session surfaces the
   outcome (updated version, or failure + the log path).

## Accepted consequences (from the grilling session)

- The consenting session is never disrupted: live replacement is tolerated
  by Pi itself (native-module quarantine + `detectInstallChange`), exactly
  as when running `pi update` in another terminal.
- Sibling instances are never killed or deferred to; graceful cross-process
  shutdown is impossible on Windows and unnecessary.
- Asking at quit time was rejected: it blocks exit and prompts during
  terminal teardown.
- A failed update is surfaced at the next launch; the next daily check
  offers again.

## Acceptance scenarios

1. With the preference enabled and a newer same-package release available,
   an interactive session shows the confirmation dialog at startup at most
   once per day.
2. Confirming starts a detached `pi update` immediately; the session is not
   interrupted and the terminal is never blocked.
3. Refusing or dismissing produces no update and no re-ask until the next
   day.
4. A differing `packageName` in the API response produces notify-only output
   and never a prompt.
5. With the preference disabled, nothing checks, asks, or updates.
6. Print-mode and RPC sessions never check, ask, or update.
7. While an update to the same version is in flight, no duplicate prompt
   appears.
8. The next interactive launch after an update reports the outcome.
9. History records consent answers, update starts, and outcomes without
   secrets or raw command output.
