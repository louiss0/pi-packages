import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Pi extension entrypoint for Atuin-backed inline shell completion.
 *
 * Intentionally inert: completion behavior is delivered by later tickets.
 * Substantive logic will live in Pi-free modules under `shared/`.
 */
export default function piAtuinCompletion(pi: ExtensionAPI): void {
  void pi;
}
