import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Pi extension entrypoint for the Atuin account lifecycle: register, login,
 * logout, key, password, and status surfaces.
 *
 * Intentionally inert: account behavior is delivered by later tickets.
 * Substantive logic will live in Pi-free modules under `shared/`.
 */
export default function piAtuinAccount(pi: ExtensionAPI): void {
  void pi;
}
