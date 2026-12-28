import { execFile } from "node:child_process";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  BangCommandCompletionProvider,
  CarapaceCommandCatalog,
  type ExecCommand,
  type ExecResult,
} from "../shared/completion/provider";

type PiExec = (
  command: string,
  args: string[],
  options?: { signal?: AbortSignal; cwd?: string },
) => Promise<ExecResult>;

function createCarapaceExec(piExec: PiExec): ExecCommand {
  return (command, args, options) => {
    if (!options?.env) {
      if (options?.signal === undefined && options?.cwd === undefined) {
        return piExec(command, args);
      }
      return piExec(command, args, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      });
    }

    return new Promise((resolve) => {
      execFile(
        command,
        args,
        {
          encoding: "utf8",
          windowsHide: true,
          maxBuffer: 256 * 1024 * 1024,
          env: options.env,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout, stderr) => {
          if (error) {
            resolve({
              stdout,
              stderr,
              code: typeof error.code === "number" ? error.code : 1,
              killed: Boolean(error.killed) || error.name === "AbortError",
              truncated: false,
            });
            return;
          }
          resolve({
            stdout,
            stderr,
            code: 0,
            killed: false,
            truncated: false,
          });
        },
      );
    });
  };
}

export default function piCarapaceCompletion(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const carapaceExec = createCarapaceExec((command, args, options) =>
      options === undefined
        ? pi.exec(command, args)
        : pi.exec(command, args, options),
    );
    const commandCatalog = new CarapaceCommandCatalog(carapaceExec);
    commandCatalog.prefetch();

    ctx.ui.addAutocompleteProvider(
      (current) =>
        new BangCommandCompletionProvider(
          current,
          commandCatalog,
          carapaceExec,
          { cwd: ctx.cwd },
        ),
    );
  });
}
