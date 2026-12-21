---

status: accepted
date: 2026-12-21
---

# 0005 — Pi self-update is confirmed at startup and applied immediately

`pi-extension-manager` offers updates of the Pi installation itself through a
once-daily confirmation dialog in interactive sessions. A "yes" starts a
detached `pi update` immediately, in the background; a "no" means not today.
The feature is enabled by default and disabling it means never being asked.

## Context

Pi ships a complete self-update mechanism — `pi update` handles install-method
detection, managed-release staging, Windows native-module quarantine, release
locking, and smoke tests — but nothing ever invokes it from a consent-aware
surface. Interactive sessions check `pi.dev/api/latest-version` at startup
and only notify.

This design went through three shapes in one grilling session, and the path
matters because each step answered a real objection:

1. **Silent update-on-exit** (arm at startup, apply when the session quits)
   avoided live-replacing the running session but meant the user was never
   asked — consent was passive, which is a supply-chain posture change for a
   package whose entire design is built around pre-install trust review.
2. **Default-on vs opt-in** turned out to be the wrong axis entirely: once
   every update requires an explicit yes, default-on stops being a consent
   question — being asked is not a violation, being updated unasked is.
3. **Confirmed-at-startup, applied immediately** is the final shape. The
   quit-time apply machinery (arming state, the `session_shutdown` firing
   path) was removed because it is incoherent to both apply now and re-apply
   at quit.

Rejected alternatives that still shape the design:

- **Asking at quit time** blocks exit and prompts during terminal teardown,
  which is fragile; it also trains reflexive "no" answers.
- **Killing or waiting for sibling Pi instances** is impossible to do
  gracefully on Windows (no cross-process signals, no instance registry) and
  unnecessary: Pi is designed to tolerate live replacement through
  `detectInstallChange` and native-module quarantine. The session that
  consented keeps running its in-memory version and is unaffected.
- **Mirroring `pi update`'s package-name migration** would let a compromised
  version-check API redirect installation to an arbitrary package. Prompted
  or not, automation never follows a package-name change; migrations are
  notify-only.
- **"No" means skip-this-version** was rejected: users mean "not now", so a
  negative answer re-arms the question the next day.

## Decision

Interactive sessions check `pi.dev/api/latest-version` at most once per day,
respecting `PI_OFFLINE` and `PI_SKIP_VERSION_CHECK`. When a newer
same-package release exists, the user is asked in a confirmation dialog
whether to update now. On confirmation a detached `pi update` process starts
immediately with output to a log file; the running session continues on its
in-memory version. On refusal or dismissal nothing happens until the next
daily check. Updates already in flight suppress duplicate prompts. Outcomes
are reported at the next launch. Non-interactive sessions never check, ask,
or update. The preference defaults to enabled; disabling it means never
being asked and never being updated.

## Consequences

- The update monitor for managed packages remains check-and-notify; this
  consent flow applies only to Pi itself.
- The current session is never disrupted: the update applies to future
  launches, exactly as if the user had run `pi update` in another terminal.
- A crashed session loses nothing; consent is never recorded as state, only
  update starts are.
- A failed update is surfaced at the next launch with the log path; the next
  daily check offers again.
- If Pi ever grows an instance registry or control channel, sibling handling
  can be revisited without changing the consent or guard design.
