import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

/** Minimal host surface extension factories may touch at load time. */
export function makeExtensionApi(): ExtensionAPI {
  return {
    events: { emit: vi.fn(), on: vi.fn() },
    on: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
  } as unknown as ExtensionAPI;
}
