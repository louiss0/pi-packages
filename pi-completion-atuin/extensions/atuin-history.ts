import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Pi extension entrypoint for the Atuin history picker, execution-aware
 * recording, deletion, and sync triggers.
 *
 * Intentionally inert: history behavior is delivered by later tickets.
 * Substantive logic will live in Pi-free modules under `shared/`.
 */
export default function piAtuinHistory(pi: ExtensionAPI): void {
  void pi;
}
