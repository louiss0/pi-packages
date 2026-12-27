import { describe, expect, it } from "vitest";

import {
  classifyAncestorChain,
  type ProcessAncestorRow,
} from "./launch-shell-detection";

function row(
  pid: number,
  ppid: number,
  name: string,
  options: Partial<ProcessAncestorRow> = {},
): ProcessAncestorRow {
  return {
    pid,
    ppid,
    name,
    argv: [name],
    createdAt: pid,
    ...options,
  };
}

function classify(
  rows: ProcessAncestorRow[],
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: "windows" | "posix";
    startPid?: number;
  } = {},
) {
  return classifyAncestorChain(rows, {
    startPid: options.startPid ?? 100,
    env: options.env ?? {},
    platform: options.platform ?? "posix",
  });
}

describe("classifyAncestorChain", () => {
  it.each([
    ["bash", "bash"],
    ["zsh", "zsh"],
    ["fish", "fish"],
    ["nu", "nushell"],
    ["pwsh", "powershell"],
    ["powershell", "powershell"],
  ] as const)("selects an exact supported parent shell: %s", (name, family) => {
    expect(classify([row(100, 1, name)])).toMatchObject({
      status: "confident",
      family,
      depth: 1,
    });
  });

  it("prefers process ancestry over stale shell environment evidence", () => {
    const result = classify([row(100, 1, "bash")], {
      env: { SHELL: "/bin/zsh", NU_VERSION: "0.108.0" },
    });

    expect(result).toMatchObject({ status: "confident", family: "bash" });
  });

  it("does not use NU_VERSION or SHELL as sufficient evidence", () => {
    const result = classify([row(100, 1, "unknown-launcher")], {
      env: { SHELL: "/bin/nu", NU_VERSION: "0.108.0" },
    });

    expect(result.status).toBe("inconclusive");
  });

  it("records NU_VERSION only as corroboration for a Nushell process", () => {
    const result = classify([row(100, 1, "nu")], {
      env: { NU_VERSION: "0.108.0" },
    });

    expect(result).toMatchObject({
      status: "confident",
      family: "nushell",
      corroboratedByNuVersion: true,
    });
  });

  it("skips transient shell command wrappers and selects the outer shell", () => {
    const result = classify([
      row(100, 90, "bash", { argv: ["bash", "-c", "pi"] }),
      row(90, 1, "zsh"),
    ]);

    expect(result).toMatchObject({
      status: "confident",
      family: "zsh",
      depth: 2,
    });
  });

  it("does not treat Nu -e as a transient command wrapper", () => {
    const result = classify([
      row(100, 1, "nu", { argv: ["nu", "-e", "print hi"] }),
    ]);

    expect(result).toMatchObject({ status: "confident", family: "nushell" });
  });

  it("traverses POSIX package script shells and package-manager Node", () => {
    const result = classify([
      row(100, 90, "sh", { argv: ["sh", "-c", "pi"] }),
      row(90, 80, "node", {
        argv: [
          "node",
          "/usr/lib/node_modules/npm/bin/npm-cli.js",
          "run",
          "dev",
        ],
      }),
      row(80, 1, "zsh"),
    ]);

    expect(result).toMatchObject({
      status: "confident",
      family: "zsh",
      depth: 3,
    });
  });

  it("traverses Windows cmd shims and npm package scripts", () => {
    const result = classify(
      [
        row(100, 90, "cmd.exe", {
          commandLine: "cmd.exe /c pi.cmd",
          argv: undefined,
        }),
        row(90, 80, "node.exe", {
          commandLine:
            "node.exe C:/nvm/node_modules/npm/bin/npm-cli.js run dev",
          argv: undefined,
        }),
        row(80, 1, "powershell.exe", {
          commandLine: "powershell.exe",
          argv: undefined,
        }),
      ],
      { platform: "windows" },
    );

    expect(result).toMatchObject({
      status: "confident",
      family: "powershell",
      depth: 3,
    });
  });

  it("fails closed at an opaque editor or agent boundary", () => {
    for (const boundary of ["code.exe", "devin.exe"]) {
      const result = classify([row(100, 90, boundary), row(90, 1, "bash")], {
        platform: "windows",
      });
      expect(result).toMatchObject({
        status: "inconclusive",
        reason: "opaque-or-unsupported-boundary",
      });
    }
  });

  it("fails closed for unsupported cmd.exe rather than using environment fallback", () => {
    const result = classify(
      [row(100, 1, "cmd.exe", { argv: undefined, commandLine: "cmd.exe" })],
      {
        platform: "windows",
        env: { SHELL: "C:/Program Files/Git/bin/bash.exe" },
      },
    );

    expect(result).toMatchObject({
      status: "inconclusive",
      reason: "opaque-or-unsupported-boundary",
    });
  });

  it("does not substring-match unrelated executable names", () => {
    for (const name of ["fisher", "bashful", "nunit", "zsh-wrapper"]) {
      expect(classify([row(100, 1, name)]).status).toBe("inconclusive");
    }
  });

  it("normalizes argv0 login-shell dashes", () => {
    expect(
      classify([
        row(100, 1, "zsh", { argv: ["-zsh"], executablePath: "/bin/zsh" }),
      ]),
    ).toMatchObject({ status: "confident", family: "zsh" });
  });

  it("accepts Windows executable names case-insensitively and strips .exe", () => {
    const result = classify(
      [row(100, 1, "PwSh.EXE", { argv: undefined, commandLine: "pwsh.exe" })],
      { platform: "windows" },
    );

    expect(result).toMatchObject({ status: "confident", family: "powershell" });
  });

  it("rejects legacy system-directory WSL bash.exe but accepts Git Bash", () => {
    const wsl = classify(
      [
        row(100, 1, "bash.exe", {
          executablePath: "C:/Windows/System32/bash.exe",
          commandLine: "C:/Windows/System32/bash.exe",
          argv: undefined,
        }),
      ],
      { platform: "windows" },
    );
    const gitBash = classify(
      [
        row(100, 1, "bash.exe", {
          executablePath: "C:/Program Files/Git/bin/bash.exe",
          commandLine: "C:/Program Files/Git/bin/bash.exe",
          argv: undefined,
        }),
      ],
      { platform: "windows" },
    );

    expect(wsl.status).toBe("inconclusive");
    expect(gitBash).toMatchObject({ status: "confident", family: "bash" });
  });

  it("accepts a shell at depth six and rejects one at depth seven", () => {
    const transparentAtDepth = (shellDepth: number) => {
      const rows: ProcessAncestorRow[] = [];
      for (let depth = 1; depth < shellDepth; depth += 1) {
        const pid = 200 - depth;
        rows.push(
          row(pid, pid - 1, "sh", {
            argv: ["sh", "-c", "wrapper"],
            createdAt: pid,
          }),
        );
      }
      rows.push(
        row(200 - shellDepth, 1, "bash", { createdAt: 200 - shellDepth }),
      );
      return rows;
    };

    expect(classify(transparentAtDepth(6), { startPid: 199 }).status).toBe(
      "confident",
    );
    expect(classify(transparentAtDepth(7), { startPid: 199 }).status).toBe(
      "inconclusive",
    );
  });

  it("detects PID cycles and parent-created-after-child anomalies", () => {
    const cycle = classify([
      row(100, 90, "sh", {
        argv: ["sh", "-c", "wrapper"],
        createdAt: undefined,
      }),
      row(90, 100, "sh", {
        argv: ["sh", "-c", "wrapper"],
        createdAt: undefined,
      }),
    ]);
    const reuse = classify([
      row(100, 90, "unknown-a", { createdAt: 10 }),
      row(90, 1, "bash", { createdAt: 20 }),
    ]);

    expect(cycle).toMatchObject({
      status: "inconclusive",
      reason: "pid-cycle",
    });
    expect(reuse).toMatchObject({
      status: "inconclusive",
      reason: "pid-reuse-anomaly",
    });
  });

  it("skips PowerShell command wrappers unless NoExit leaves an interactive host", () => {
    const transient = classify(
      [
        row(100, 90, "powershell.exe", {
          commandLine: "powershell.exe -NoProfile -Command pi",
          argv: undefined,
        }),
        row(90, 1, "zsh", { argv: undefined, commandLine: "zsh" }),
      ],
      { platform: "windows" },
    );
    const noExit = classify(
      [
        row(100, 1, "powershell.exe", {
          commandLine: "powershell.exe -NoExit -EncodedCommand AAAA",
          argv: undefined,
        }),
      ],
      { platform: "windows" },
    );

    expect(transient).toMatchObject({
      status: "confident",
      family: "zsh",
      depth: 2,
    });
    expect(noExit).toMatchObject({ status: "confident", family: "powershell" });
  });
});

describe("classifyAncestorChain additional boundaries", () => {
  it("reports a missing ancestor row", () => {
    expect(classify([], { startPid: 100 })).toEqual({
      status: "inconclusive",
      reason: "missing-ancestor",
      detail: "100",
    });
  });

  it("treats missing command-line data as neutral for an exact shell parent", () => {
    const result = classify([
      {
        pid: 100,
        ppid: 1,
        executablePath: "/bin/bash",
      },
    ]);

    expect(result).toMatchObject({ status: "confident", family: "bash" });
  });

  it("uses executablePath detail when a boundary has no process name", () => {
    expect(
      classify([
        {
          pid: 100,
          ppid: 1,
          executablePath: "/opt/editor",
        },
      ]),
    ).toMatchObject({ detail: "/opt/editor" });
  });

  it("falls back to pid detail when a boundary has no identity metadata", () => {
    expect(classify([{ pid: 100, ppid: 1 }])).toMatchObject({ detail: "100" });
  });

  it("traverses a directly recognized npm process", () => {
    const result = classify([
      row(100, 90, "npm", { argv: ["npm", "run", "dev"] }),
      row(90, 1, "fish"),
    ]);

    expect(result).toMatchObject({
      status: "confident",
      family: "fish",
      depth: 2,
    });
  });

  it.each([
    "powershell.exe -File C:/scripts/start.ps1",
    "powershell.exe -f C:/scripts/start.ps1",
    "powershell.exe -NonInteractive",
    "powershell.exe C:/scripts/start.ps1",
  ])("skips transient PowerShell invocation shape: %s", (commandLine) => {
    const result = classify(
      [
        row(100, 90, "powershell.exe", { commandLine, argv: undefined }),
        row(90, 1, "zsh", { commandLine: "zsh", argv: undefined }),
      ],
      { platform: "windows" },
    );

    expect(result).toMatchObject({
      status: "confident",
      family: "zsh",
      depth: 2,
    });
  });

  it("parses quoted command lines without treating quoted text as options", () => {
    const result = classify(
      [
        row(100, 1, "powershell.exe", {
          commandLine: 'powershell.exe "-NotARealSwitch" "still text"',
          argv: undefined,
        }),
      ],
      { platform: "windows" },
    );

    expect(result).toMatchObject({ status: "confident", family: "powershell" });
  });
});

describe("shell script wrapper classification", () => {
  it.each([
    ["bash", "bash /tmp/start.sh"],
    ["zsh", "zsh /tmp/start.zsh"],
    ["fish", "fish /tmp/start.fish"],
    ["nu", "nu /tmp/start.nu"],
  ] as const)("skips an obvious %s script wrapper", (_name, commandLine) => {
    const result = classify([
      row(100, 90, _name, { commandLine, argv: undefined }),
      row(90, 1, "bash"),
    ]);

    expect(result).toMatchObject({
      status: "confident",
      family: "bash",
      depth: 2,
    });
  });
});

describe("executable identity evidence", () => {
  it("does not use argv0 alone as sufficient shell identity", () => {
    const result = classify([
      {
        pid: 100,
        ppid: 1,
        commandLine: "-zsh",
      },
    ]);

    expect(result).toMatchObject({
      status: "inconclusive",
      reason: "opaque-or-unsupported-boundary",
    });
  });
});
