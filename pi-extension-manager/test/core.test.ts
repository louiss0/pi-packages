import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  BunApprovalBackend,
  NpmApprovalBackend,
  PnpmApprovalBackend,
  findPnpmApprovalInfo,
  parseBunUntrusted,
  parsePnpmIgnoredBuilds,
} from "../src/approvals";
import {
  NpmDiscoveryProvider,
  npmPiPackageSearchText,
  type CommandRunner,
  inspectTarballEntries,
  parsePackageSource,
  parseTarballEntries,
  resolveNpmVersion,
} from "../src/core";
import {
  appendHistory,
  historyPath,
  readHistory,
  shouldRunDailyCheck,
} from "../src/state";

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function tarHeader(name: string, size: number, type = "0"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 99), 0, "utf8");
  header.write(octal(0o644, 8), 100, "utf8");
  header.write(octal(0, 8), 108, "utf8");
  header.write(octal(0, 8), 116, "utf8");
  header.write(octal(size, 12), 124, "utf8");
  header.write(octal(0, 12), 136, "utf8");
  header.write("        ", 148, "utf8");
  header.write(type, 156, "utf8");
  header.write("ustar\0", 257, "utf8");
  header.write("00", 263, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "utf8");
  return header;
}

function makeTar(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [path, text] of Object.entries(files)) {
    const content = Buffer.from(text, "utf8");
    chunks.push(tarHeader(`package/${path}`, content.length));
    chunks.push(content);
    const padding = (512 - (content.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

describe("package source parsing", () => {
  it("parses scoped npm sources and exact pins", () => {
    expect(parsePackageSource("npm:@scope/pkg@1.2.3")).toMatchObject({
      type: "npm",
      name: "@scope/pkg",
      version: "1.2.3",
      pinned: true,
    });
  });

  it("parses HTTPS git sources with refs", () => {
    expect(parsePackageSource("https://github.com/a/b.git@v1")).toMatchObject({
      type: "git",
      host: "github.com",
      path: "a/b",
      ref: "v1",
      pinned: true,
    });
  });

  it("parses git shorthand behind the explicit git prefix", () => {
    expect(parsePackageSource("git:owner/repo@v1")).toMatchObject({
      type: "git",
      host: "github.com",
      path: "owner/repo",
      repo: "https://github.com/owner/repo",
      ref: "v1",
    });
  });

  it("treats ordinary filesystem input as local", () => {
    expect(parsePackageSource("./fixtures/pkg")).toMatchObject({
      type: "local",
    });
  });
});

describe("npm discovery", () => {
  it("uses the npm registry HTTP search endpoint and preserves result evidence", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          objects: [
            {
              package: {
                name: "pi-demo",
                version: "1.2.3",
                description: "Demo package",
                date: "2026-01-02T00:00:00.000Z",
                publisher: {
                  username: "Publisher",
                  email: "publisher@example.com",
                },
                links: { repository: "https://github.com/example/pi-demo" },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const results = await new NpmDiscoveryProvider(fetcher).search("demo", 10);
    expect(urls[0]).toContain("https://registry.npmjs.org/-/v1/search?");
    expect(urls[0]).toContain("keywords%3Api-package");
    expect(results[0]).toMatchObject({
      name: "pi-demo",
      publisher: "Publisher",
      repository: "https://github.com/example/pi-demo",
    });
  });
});

it("always constrains discovery to Pi packages and removes keyword overrides", () => {
  expect(npmPiPackageSearchText("react forms")).toBe(
    "keywords:pi-package react forms",
  );
  expect(npmPiPackageSearchText("keywords:pi-package react")).toBe(
    "keywords:pi-package react",
  );
  expect(npmPiPackageSearchText("-keywords:pi-package react")).toBe(
    "keywords:pi-package react",
  );
  expect(npmPiPackageSearchText("keywords:other react")).toBe(
    "keywords:pi-package react",
  );
});

describe("npm version resolution", () => {
  it("resolves dist-tags, exact versions, and semver ranges", () => {
    const versions = ["1.0.0", "1.2.0", "2.0.0"];
    expect(resolveNpmVersion(undefined, { latest: "2.0.0" }, versions)).toBe(
      "2.0.0",
    );
    expect(resolveNpmVersion("beta", { beta: "1.2.0" }, versions)).toBe(
      "1.2.0",
    );
    expect(resolveNpmVersion("^1.0.0", {}, versions)).toBe("1.2.0");
    expect(resolveNpmVersion("1.0.0", {}, versions)).toBe("1.0.0");
  });
});

describe("tarball inspection", () => {
  it("extracts the manifest, resource declaration, files, and lifecycle scripts", () => {
    const tar = makeTar({
      "package.json": JSON.stringify({
        name: "pkg",
        version: "1.0.0",
        pi: { extensions: ["extensions/index.ts"] },
        scripts: { postinstall: "node install.js" },
        dependencies: { dep: "^1.0.0" },
      }),
      "extensions/index.ts": "export default function() {}",
    });
    const inspection = inspectTarballEntries(
      parseTarballEntries(gzipSync(tar)),
    );
    expect(inspection.packageName).toBe("pkg");
    expect(inspection.files).toContain("extensions/index.ts");
    expect(inspection.pi).toEqual({ extensions: ["extensions/index.ts"] });
    expect(inspection.scripts).toEqual([
      { hook: "postinstall", command: "node install.js" },
    ]);
    expect(inspection.dependencies).toEqual({ dep: "^1.0.0" });
  });
});

describe("approval output parsers", () => {
  it("parses pnpm ignored-builds package names", () => {
    expect(
      parsePnpmIgnoredBuilds(
        "Ignored build scripts:\n  esbuild\n  @biomejs/biome\nhint: use approve-builds\n",
      ),
    ).toEqual(["esbuild", "@biomejs/biome"]);
  });

  it("does not report explicitly denied pnpm builds as pending in sectioned output", () => {
    expect(
      parsePnpmIgnoredBuilds(
        "Denied:\n  denied-pkg\n\nAwaiting approval:\n  esbuild\n  @scope/pkg build\n",
      ),
    ).toEqual(["esbuild", "@scope/pkg"]);
  });

  it("parses bun untrusted rows and manual trust cases", () => {
    const rows = parseBunUntrusted(
      "./node_modules/esbuild @0.28.2\n » [postinstall]: node install.js\n\n./node_modules/git-dep @abc\n » cannot be trusted by name\n",
    );
    expect(rows).toEqual([
      { name: "esbuild", version: "0.28.2", cannotTrustByName: false },
      { name: "git-dep", version: "abc", cannotTrustByName: true },
    ]);
  });
});

describe("approval backend capabilities", () => {
  const runner: CommandRunner = {
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  };

  it("marks npm 11.16+ advisory and npm 12+ enforcing", () => {
    const backend = new NpmApprovalBackend(runner, ["npm"]);
    expect(backend.capability("11.15.0").supported).toBe(false);
    expect(backend.capability("11.16.0")).toMatchObject({
      supported: true,
      mode: "advisory",
    });
    expect(backend.capability("12.0.0")).toMatchObject({
      supported: true,
      mode: "enforcing",
    });
  });

  it("marks pnpm 11+ enforcing and Bun available enforcing", () => {
    expect(
      new PnpmApprovalBackend(runner, ["pnpm"]).capability("11.17.0"),
    ).toMatchObject({ supported: true, mode: "enforcing" });
    expect(
      new PnpmApprovalBackend(runner, ["pnpm"]).capability("10.99.0").supported,
    ).toBe(false);
    expect(
      new BunApprovalBackend(runner, ["bun"]).capability("1.3.0"),
    ).toMatchObject({ supported: true, mode: "enforcing" });
  });
});

describe("pnpm approval keys", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("prefers exact non-registry artifact keys over package-name trust", async () => {
    const dir = await mkdtemp(join(tmpdir(), "extmgr-pnpm-lock-"));
    dirs.push(dir);
    await writeFile(
      join(dir, "pnpm-lock.yaml"),
      `lockfileVersion: '9.0'\npackages:\n  foo@git+https://github.com/org/foo.git#abc123:\n    resolution: {}\n  bar@1.2.3:\n    resolution: {}\n`,
      "utf8",
    );
    await expect(findPnpmApprovalInfo(dir, "foo", "1.0.0")).resolves.toEqual({
      approvalKey: "foo@git+https://github.com/org/foo.git#abc123",
      artifactKind: "git",
    });
    await expect(findPnpmApprovalInfo(dir, "bar", "1.2.3")).resolves.toEqual({
      approvalKey: "bar@1.2.3",
      artifactKind: "registry",
    });
  });
});

describe("package-owned state", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("appends and reads redacted JSONL history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "extmgr-state-test-"));
    dirs.push(dir);
    await appendHistory(dir, {
      action: "install",
      outcome: "success",
      source: "npm:pkg",
      scope: "user",
    });
    await appendHistory(dir, {
      action: "build-approval",
      outcome: "failure",
      message: "denied",
    });
    const events = await readHistory(dir, 10);
    expect(events).toHaveLength(2);
    expect(events[0]?.action).toBe("build-approval");
    expect(events[1]?.source).toBe("npm:pkg");
    expect(historyPath(dir)).toContain("pi-extension-manager");
  });

  it("uses a daily update-monitor cadence", () => {
    expect(shouldRunDailyCheck({})).toBe(true);
    expect(
      shouldRunDailyCheck({ lastCheckedAt: new Date().toISOString() }),
    ).toBe(false);
    expect(
      shouldRunDailyCheck({
        lastCheckedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      }),
    ).toBe(true);
  });
});
