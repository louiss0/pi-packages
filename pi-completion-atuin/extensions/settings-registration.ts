/**
 * Shared `pi-extension-settings:register` emission for the
 * pi-completion-atuin entrypoints. The settings registry overwrites per
 * extension name, so every entrypoint must emit the complete shared list —
 * a partial list would drop settings from the settings UI.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingDefinition } from "@juanibiapina/pi-extension-settings";

import {
  ATUIN_EXTENSION_SETTING_DEFINITIONS,
} from "../shared/settings";
import { EXTENSION_NAME } from "../shared/state/types";

/** Emit the full Atuin extension settings list for this entrypoint. */
export function registerAtuinExtensionSettings(pi: ExtensionAPI): void {
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...ATUIN_EXTENSION_SETTING_DEFINITIONS] as SettingDefinition[],
  });
}
