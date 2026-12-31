import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getSetting,
  type SettingDefinition,
  type SettingStorageOptions,
} from "@juanibiapina/pi-extension-settings";

import { AtuinInlineCompletionProvider } from "../shared/completion/provider";
import {
  createCompletionService,
  createNodeCompletionDeps,
  type CompletionService,
  type CompletionServiceDeps,
  type CreateCompletionServiceInput,
} from "../shared/completion/service";
import {
  ATUIN_EXTENSION_SETTING_DEFINITIONS,
  DEFAULT_ATUIN_EXTENSION_SETTINGS,
  resolveCompletionSettings,
  type AtuinBackend,
  type AtuinCompletionSettings,
  type RawCompletionSettings,
} from "../shared/settings";
import { EXTENSION_NAME } from "../shared/state/types";
import { createSessionNotifier } from "./session-notify";

const COMPLETION_DEFAULTS = DEFAULT_ATUIN_EXTENSION_SETTINGS.completion;

export type AtuinSettingReader = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
  options: SettingStorageOptions,
) => string | undefined;

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinCompletionExtensionDependencies {
  readSetting?: AtuinSettingReader;
  createDeps?: (
    overrides?: Partial<CompletionServiceDeps>,
  ) => CompletionServiceDeps;
  createService?: (input: CreateCompletionServiceInput) => CompletionService;
}

function resolveBackend(raw: string | undefined): AtuinBackend {
  return raw === "direct" || raw === "cli" ? raw : "auto";
}

function readExtensionSetting(
  readSetting: AtuinSettingReader,
  ctx: Pick<ExtensionContext, "cwd">,
  settingId: string,
  defaultValue: string,
): string | undefined {
  return readSetting(EXTENSION_NAME, settingId, defaultValue, {
    cwd: ctx.cwd,
  });
}

function readRawCompletionSettings(
  readSetting: AtuinSettingReader,
  ctx: Pick<ExtensionContext, "cwd">,
): RawCompletionSettings {
  return {
    inlineCompletion: readExtensionSetting(
      readSetting,
      ctx,
      "inlineCompletion",
      String(COMPLETION_DEFAULTS.inlineCompletion),
    ),
    triggerAfterChars: readExtensionSetting(
      readSetting,
      ctx,
      "triggerAfterChars",
      String(COMPLETION_DEFAULTS.triggerAfterChars),
    ),
    excludeFailedInline: readExtensionSetting(
      readSetting,
      ctx,
      "excludeFailedInline",
      String(COMPLETION_DEFAULTS.excludeFailedInline),
    ),
    maxInlineSuggestions: readExtensionSetting(
      readSetting,
      ctx,
      "maxInlineSuggestions",
      String(COMPLETION_DEFAULTS.maxInlineSuggestions),
    ),
  };
}

function readCompletionSettings(
  readSetting: AtuinSettingReader,
  ctx: Pick<ExtensionContext, "cwd">,
): AtuinCompletionSettings {
  return resolveCompletionSettings(readRawCompletionSettings(readSetting, ctx));
}

/**
 * Pi extension entrypoint for Atuin-backed inline shell completion.
 *
 * Registers the full extension settings list, then on `session_start`
 * resolves the completion service once (config inspection + read-only
 * `history.db` open + query context) and stacks an autocomplete provider
 * that suggests ranked Atuin history commands at the end of `!`/`!!`
 * shell commands. All substantive logic lives in Pi-free modules under
 * `shared/`; this file only composes Pi-facing settings, events, and the
 * autocomplete seam.
 */
export default function piAtuinCompletion(
  pi: ExtensionAPI,
  dependencies: AtuinCompletionExtensionDependencies = {},
): void {
  const readSetting: AtuinSettingReader =
    dependencies.readSetting ??
    ((name, id, fallback, options) => getSetting(name, id, fallback, options));

  // The registry overwrites per extension name, so every entrypoint must
  // emit the complete shared list — a partial list would drop settings.
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...ATUIN_EXTENSION_SETTING_DEFINITIONS] as SettingDefinition[],
  });

  const openServices = new Set<CompletionService>();

  pi.on("session_start", (_event, ctx) => {
    // A rebind or session switch can start a new session without an
    // intervening session_shutdown — release the previous session's
    // services before stacking new ones.
    for (const service of openServices) {
      service.close();
    }
    openServices.clear();

    // Headless-safe warnings: ui.notify interactively, stderr otherwise —
    // stdout carries the print/json event stream or the RPC protocol.
    const notify = createSessionNotifier(ctx);

    // The Pi session cwd drives directory/workspace filter scoping and VCS
    // root detection — it is not necessarily the process cwd.
    const deps = (dependencies.createDeps ?? createNodeCompletionDeps)({
      cwd: ctx.cwd,
    });
    const backend = resolveBackend(
      readExtensionSetting(
        readSetting,
        ctx,
        "backend",
        DEFAULT_ATUIN_EXTENSION_SETTINGS.backend,
      ),
    );
    const service = (dependencies.createService ?? createCompletionService)({
      backend,
      deps,
    });
    openServices.add(service);

    if (service.ignoredFilterModes.length > 0) {
      notify(
        `${EXTENSION_NAME}: ignoring unrecognized filter_mode value(s): ` +
          service.ignoredFilterModes.join(", "),
        "warning",
      );
    }

    ctx.ui.addAutocompleteProvider(
      (current) =>
        new AtuinInlineCompletionProvider(current, {
          service,
          getSettings: () => readCompletionSettings(readSetting, ctx),
        }),
    );
  });

  pi.on("session_shutdown", () => {
    for (const service of openServices) {
      service.close();
    }
    openServices.clear();
  });
}
