import { describe, expect, it } from "vitest";

import piAtuinAccount from "../extensions/atuin-account";
import piAtuinCompletion from "../extensions/atuin-completion";
import piAtuinHistory from "../extensions/atuin-history";
import piAtuinSync from "../extensions/atuin-sync";
import { makeExtensionApi } from "./pi-mock";

const entrypoints = [
  ["atuin-completion", piAtuinCompletion],
  ["atuin-history", piAtuinHistory],
  ["atuin-account", piAtuinAccount],
  ["atuin-sync", piAtuinSync],
] as const;

describe("extension entrypoints", () => {
  it.each(entrypoints)(
    "%s default-exports a Pi extension factory",
    (_name, factory) => {
      expect(typeof factory).toBe("function");
      // The scaffold factories are intentionally light; invoking them must
      // not throw and must not require a live Pi host.
      expect(() => factory(makeExtensionApi())).not.toThrow();
    },
  );
});
