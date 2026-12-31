import { Picker } from "@code-fixer-23/pi-form-components";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSetting } from "@juanibiapina/pi-extension-settings";

import {
  createNodeCompletionDeps,
  type CompletionServiceDeps,
} from "../shared/completion/service";
import { describePickerRow, matchPickerRows } from "../shared/picker/display";
import { planPickerInsertion } from "../shared/picker/insertion";
import {
  createPickerService,
  type CreatePickerServiceInput,
  type PickerService,
  type PickerSession,
} from "../shared/picker/service";
import { DEFAULT_ATUIN_EXTENSION_SETTINGS } from "../shared/settings";
import { EXTENSION_NAME } from "../shared/state/types";
import { createSessionNotifier } from "./session-notify";

export const ATUIN_HISTORY_PICKER_ITEM_LIMIT = 15;

/** How long `open` waits before surfacing a "loading history" notice. */
const LOAD_NOTICE_DELAY_MS = 200;

export type AtuinPickerTheme = ConstructorParameters<typeof Picker<string>>[2];
export type AtuinPickerTui = ConstructorParameters<typeof Picker<string>>[3];

/**
 * `Picker` subclass for Atuin execution rows. Item values are history entry
 * ids; `matchItems` delegates to the session's chunked/cancellable fzf
 * searcher (async — the picker keeps previous matches while pending) and
 * `describeItem` renders the flattened command plus the metadata
 * description built by `shared/picker`.
 */
export class AtuinHistoryPicker extends Picker<string> {
  constructor(
    session: PickerSession,
    theme: AtuinPickerTheme,
    tui: AtuinPickerTui,
    done: (value: string | null) => void,
  ) {
    super(
      "atuin-history",
      {
        items: session.corpus.ids,
        itemLimit: ATUIN_HISTORY_PICKER_ITEM_LIMIT,
        title: "Atuin history",
        helpText:
          "type to fuzzy search — 'exact  ^prefix  suffix$  !inverse  | or",
        matchItems: (items, query) =>
          matchPickerRows(session.searcher, items, query),
        describeItem: (item) => {
          const row = session.corpus.byId.get(item);
          return row === undefined
            ? { label: item }
            : describePickerRow(row, session.nowNs, session.homeDir);
        },
      },
      theme,
      tui,
      done,
    );
  }
}

/** Present the picker as a centered overlay; resolves to the picked id. */
export function presentAtuinHistoryPicker(
  ctx: Pick<ExtensionContext, "ui">,
  session: PickerSession,
): Promise<string | null> {
  return ctx.ui.custom<string | null>(
    (tui, theme, _keybindings, done) =>
      new AtuinHistoryPicker(session, theme, tui, done),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "70%",
      },
    },
  );
}

export type AtuinPickerSettingReader = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
  options: { cwd: string },
) => string | undefined;

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinHistoryPickerDependencies {
  readSetting?: AtuinPickerSettingReader;
  createDeps?: (
    overrides?: Partial<CompletionServiceDeps>,
  ) => CompletionServiceDeps;
  createService?: (input: CreatePickerServiceInput) => PickerService;
  presentPicker?: (
    ctx: ExtensionContext,
    session: PickerSession,
  ) => Promise<string | null>;
}

export interface AtuinHistoryPickerController {
  /** `alt+h` handler: ensure service → load session → pick → insert. */
  open(ctx: ExtensionContext): Promise<void>;
  /** Release the session-cached service (called on `session_shutdown`). */
  close(): void;
}

function resolveBackend(raw: string | undefined): "auto" | "direct" | "cli" {
  return raw === "direct" || raw === "cli" ? raw : "auto";
}

/**
 * Compose the `alt+h` history picker for the recording entrypoint. The
 * `PickerService` is created lazily on first use and cached for the Pi
 * session, so `history.db` is only opened when the user actually asks for
 * the picker and repeat presses reuse the scanned corpus + fzf index.
 */
export function createAtuinHistoryPickerController(
  dependencies: AtuinHistoryPickerDependencies = {},
): AtuinHistoryPickerController {
  const readSetting: AtuinPickerSettingReader =
    dependencies.readSetting ??
    ((name, id, fallback, options) => getSetting(name, id, fallback, options));
  const createDeps = dependencies.createDeps ?? createNodeCompletionDeps;
  const createService = dependencies.createService ?? createPickerService;
  const presentPicker = dependencies.presentPicker ?? presentAtuinHistoryPicker;

  let service: PickerService | undefined;
  let serviceCwd: string | undefined;
  let unavailableNotified = false;
  /** Set by `close()`; suppresses error notices from in-flight opens. */
  let closed = false;
  /**
   * Cancels the in-flight corpus scan for `service`. Recreated whenever the
   * service is (re)created; `close()` and session-cwd changes abort it so a
   * large `history.db` scan never keeps running for a dead picker.
   */
  let scanAbort: AbortController | undefined;

  const ensureService = (ctx: ExtensionContext): PickerService => {
    // Recreate when the session cwd changed (defensive — Pi sessions are
    // normally cwd-stable for their whole lifetime).
    if (service === undefined || serviceCwd !== ctx.cwd) {
      scanAbort?.abort();
      scanAbort = undefined;
      service?.close();
      const deps = createDeps({ cwd: ctx.cwd });
      const backend = resolveBackend(
        readSetting(
          EXTENSION_NAME,
          "backend",
          DEFAULT_ATUIN_EXTENSION_SETTINGS.backend,
          { cwd: ctx.cwd },
        ),
      );
      service = createService({ backend, deps });
      serviceCwd = ctx.cwd;
      scanAbort = new AbortController();
      unavailableNotified = false;
      if (service.ignoredFilterModes.length > 0) {
        createSessionNotifier(ctx)(
          `${EXTENSION_NAME}: ignoring unrecognized filter_mode value(s): ` +
            service.ignoredFilterModes.join(", "),
          "warning",
        );
      }
    }
    return service;
  };

  return {
    async open(ctx: ExtensionContext): Promise<void> {
      closed = false;
      const notify = createSessionNotifier(ctx);
      // The session abort signal (agent run teardown) also cancels an
      // in-flight corpus scan; `close()` aborts via `scanAbort` directly.
      const onSessionAbort = () => scanAbort?.abort();
      const sessionSignal = ctx.signal;
      if (sessionSignal !== undefined) {
        if (sessionSignal.aborted) {
          onSessionAbort();
        } else {
          sessionSignal.addEventListener("abort", onSessionAbort, {
            once: true,
          });
        }
      }
      try {
        const pickerService = ensureService(ctx);
        if (pickerService.status !== "ready") {
          if (!unavailableNotified) {
            unavailableNotified = true;
            notify(
              `${EXTENSION_NAME}: history picker unavailable` +
                (pickerService.detail !== undefined
                  ? ` — ${pickerService.detail}`
                  : ""),
              "warning",
            );
          }
          return;
        }

        const scanSignal = scanAbort?.signal;
        const opening = pickerService.open(
          scanSignal !== undefined ? { signal: scanSignal } : undefined,
        );
        let session = await Promise.race([
          opening,
          new Promise<"pending">((resolve) =>
            setTimeout(() => resolve("pending"), LOAD_NOTICE_DELAY_MS),
          ),
        ]);
        if (session === "pending") {
          notify(`${EXTENSION_NAME}: loading history…`, "info");
          session = await opening;
        }
        if (session === null) {
          return;
        }

        const pickedId = await presentPicker(ctx, session);
        if (pickedId === null) {
          return;
        }
        const row = session.corpus.byId.get(pickedId);
        if (row === undefined) {
          return;
        }

        // Smart non-destructive insertion: `!command` into an empty editor,
        // prefix-preserving replacement inside a `!`/`!!` shell draft, and
        // a warning (never an overwrite) for any other draft.
        const plan = planPickerInsertion(ctx.ui.getEditorText(), row.command);
        if (plan.text !== null) {
          ctx.ui.setEditorText(plan.text);
        } else if (plan.notice !== null) {
          notify(plan.notice, "warning");
        }
      } catch (error) {
        // A scan cancelled by close()/session abort resolves to null rather
        // than throwing, but a store closed mid-iteration can still surface
        // here — and shutdown must not produce a late error notice.
        if (closed) {
          return;
        }
        const message =
          error instanceof Error && error.message.length > 0
            ? error.message
            : "Failed to open Atuin history";
        notify(message, "error");
      } finally {
        sessionSignal?.removeEventListener("abort", onSessionAbort);
      }
    },

    close(): void {
      closed = true;
      scanAbort?.abort();
      scanAbort = undefined;
      service?.close();
      service = undefined;
      serviceCwd = undefined;
      unavailableNotified = false;
    },
  };
}
