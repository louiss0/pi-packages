import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  type CommandRunner,
  type InstallScope,
  type LifecycleScript,
  NodeCommandRunner,
  gitInstallRoot,
  npmInstallRoot,
  packageManagerFromCommand,
  readJsonFile,
} from "./core";

export type ApprovalManager = "npm" | "pnpm" | "bun";
export type ApprovalCapabilityMode = "enforcing" | "advisory" | "unsupported";

export interface ManagerCapability {
  manager: string;
  supported: boolean;
  mode: ApprovalCapabilityMode;
  version?: string;
  reason?: string;
}

export interface ApprovalRoot {
  path: string;
  scope: InstallScope;
  kind: "npm-root" | "git-checkout";
}

export interface PendingBuild {
  id: string;
  manager: ApprovalManager;
  packageName: string;
  version?: string;
  approvalKey?: string;
  artifactKind?: "registry" | "git" | "tarball" | "local" | "unknown";
  root: string;
  rootKind: ApprovalRoot["kind"];
  scope: InstallScope;
  scripts: LifecycleScript[];
  warnings: string[];
  unsupported?: boolean;
  skillRequests?: string[];
}

export interface ApprovalDecisionResult {
  decision: "approved" | "denied";
  item: PendingBuild;
  breadth?: "exact" | "name";
  warnings: string[];
}

export interface ApprovalBackend {
  manager: ApprovalManager;
  capability(version?: string): ManagerCapability;
  prepareRoot?(root: string): Promise<void>;
  listPending(root: ApprovalRoot): Promise<PendingBuild[]>;
  listSkillRequests?(root: ApprovalRoot, version?: string): Promise<string[]>;
  approve(
    item: PendingBuild,
    breadth: "exact" | "name",
  ): Promise<ApprovalDecisionResult>;
  deny(item: PendingBuild): Promise<ApprovalDecisionResult>;
}

function versionParts(version: string | undefined): [number, number, number] {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3])]
    : [0, 0, 0];
}

function atLeast(
  version: string | undefined,
  major: number,
  minor: number,
): boolean {
  const [a, b] = versionParts(version);
  return a > major || (a === major && b >= minor);
}

async function commandVersion(
  runner: CommandRunner,
  command: readonly string[],
): Promise<string | undefined> {
  try {
    const result = await runConfigured(runner, command, ["--version"], {});
    return result.stdout.trim().split(/\s+/).at(-1) ?? result.stdout.trim();
  } catch {
    return undefined;
  }
}

async function runConfigured(
  runner: CommandRunner,
  configured: readonly string[],
  args: string[],
  options: { cwd?: string; timeoutMs?: number },
) {
  const [command, ...prefix] = configured.length ? configured : ["npm"];
  return runner.run(command ?? "npm", [...prefix, ...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    env: { ...process.env, CI: "1", GIT_TERMINAL_PROMPT: "0" },
  });
}

function splitNameVersionKey(key: string): { name: string; version?: string } {
  const index = key.lastIndexOf("@");
  if (index > 0)
    return { name: key.slice(0, index), version: key.slice(index + 1) };
  return { name: key };
}

function scriptsFromManifest(
  manifest: Record<string, unknown> | undefined,
): LifecycleScript[] {
  if (!manifest) return [];
  const scripts = manifest["scripts"];
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
    return [];
  return Object.entries(scripts as Record<string, unknown>)
    .filter(
      ([hook, command]) =>
        ["preinstall", "install", "postinstall", "prepare"].includes(hook) &&
        typeof command === "string",
    )
    .map(([hook, command]) => ({ hook, command: command as string }));
}

async function findPackageManifest(
  root: string,
  name: string,
): Promise<Record<string, unknown> | undefined> {
  const direct = await readJsonFile(
    join(root, "node_modules", name, "package.json"),
  );
  if (direct) return direct;
  const pnpmDir = join(root, "node_modules", ".pnpm");
  if (existsSync(pnpmDir)) {
    const encoded = name.replace("/", "+");
    const entries = await readdir(pnpmDir, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(`${encoded}@`))
        continue;
      const nested = await readJsonFile(
        join(pnpmDir, entry.name, "node_modules", name, "package.json"),
      );
      if (nested) return nested;
    }
  }
  return undefined;
}

function pendingId(
  manager: ApprovalManager,
  root: string,
  name: string,
  version?: string,
): string {
  return `${manager}:${root}:${name}${version ? `@${version}` : ""}`;
}

async function pendingBuild(
  manager: ApprovalManager,
  root: ApprovalRoot,
  name: string,
  version?: string,
  warnings: string[] = [],
): Promise<PendingBuild> {
  const manifest = await findPackageManifest(root.path, name);
  const resolvedVersion =
    version ??
    (typeof manifest?.["version"] === "string"
      ? manifest["version"]
      : undefined);
  const scripts = scriptsFromManifest(manifest);
  if (scripts.length === 0)
    warnings.push(
      "No installed package manifest or lifecycle script text could be read.",
    );
  return {
    id: pendingId(manager, root.path, name, resolvedVersion),
    manager,
    packageName: name,
    ...(resolvedVersion ? { version: resolvedVersion } : {}),
    root: root.path,
    rootKind: root.kind,
    scope: root.scope,
    scripts,
    warnings,
  };
}

export class NpmApprovalBackend implements ApprovalBackend {
  readonly manager = "npm" as const;
  constructor(
    private readonly runner: CommandRunner,
    private readonly configured: readonly string[],
  ) {}

  capability(version?: string): ManagerCapability {
    if (!version)
      return {
        manager: this.manager,
        supported: false,
        mode: "unsupported",
        reason: "npm is not available.",
      };
    if (atLeast(version, 12, 0))
      return {
        manager: this.manager,
        supported: true,
        mode: "enforcing",
        version,
      };
    if (atLeast(version, 11, 16)) {
      return {
        manager: this.manager,
        supported: true,
        mode: "advisory",
        version,
        reason:
          "npm 11 approval is advisory/retroactive; scripts may already have executed before approval.",
      };
    }
    return {
      manager: this.manager,
      supported: false,
      mode: "unsupported",
      version,
      reason: "npm install-script approval requires npm 11.16 or newer.",
    };
  }

  async listPending(root: ApprovalRoot): Promise<PendingBuild[]> {
    const result = await runConfigured(
      this.runner,
      this.configured,
      ["approve-scripts", "--allow-scripts-pending", "--json"],
      {
        cwd: root.path,
        timeoutMs: 30_000,
      },
    );
    const parsed = JSON.parse(result.stdout) as {
      allowScripts?: Array<{
        name?: string;
        changes?: Array<{ key?: string; change?: string }>;
      }>;
    };
    const pending: PendingBuild[] = [];
    for (const entry of parsed.allowScripts ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.change !== "pending" || !change.key) continue;
        const split = splitNameVersionKey(change.key);
        pending.push(
          await pendingBuild(
            this.manager,
            root,
            entry.name ?? split.name,
            split.version,
          ),
        );
      }
    }
    return pending;
  }

  async approve(
    item: PendingBuild,
    breadth: "exact" | "name",
  ): Promise<ApprovalDecisionResult> {
    const args = ["approve-scripts", item.packageName, "--json"];
    if (breadth === "name") args.push("--no-allow-scripts-pin");
    await runConfigured(this.runner, this.configured, args, {
      cwd: item.root,
      timeoutMs: 30_000,
    });
    const warnings: string[] = [];
    const rebuild = await runConfigured(
      this.runner,
      this.configured,
      ["rebuild", item.packageName],
      {
        cwd: item.root,
        timeoutMs: 120_000,
      },
    ).catch((error) => error as Error);
    if (rebuild instanceof Error)
      warnings.push(
        `Approval was written, but npm rebuild failed: ${rebuild.message}`,
      );
    return { decision: "approved", item, breadth, warnings };
  }

  async deny(item: PendingBuild): Promise<ApprovalDecisionResult> {
    await runConfigured(
      this.runner,
      this.configured,
      ["deny-scripts", item.packageName, "--json"],
      {
        cwd: item.root,
        timeoutMs: 30_000,
      },
    );
    return { decision: "denied", item, warnings: [] };
  }
}

export function parsePnpmIgnoredBuilds(output: string): string[] {
  const names: string[] = [];
  const lines = output.split(/\r?\n/);
  const sectioned = lines.some((line) =>
    /^\s*(Denied|Awaiting approval):?\s*$/i.test(line),
  );
  let awaiting = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (sectioned) {
      if (/^Denied:?\s*$/i.test(trimmed)) {
        awaiting = false;
        continue;
      }
      if (/^Awaiting approval:?\s*$/i.test(trimmed)) {
        awaiting = true;
        continue;
      }
      if (!awaiting || !trimmed || trimmed.startsWith("hint:")) continue;
      const name = trimmed.split(/\s+/)[0];
      if (name && !name.includes("Cannot identify")) names.push(name);
      continue;
    }
    if (line.startsWith("hint:")) break;
    const match = line.match(/^\s{2}([^\s].*)$/);
    if (match?.[1] && !match[1].includes("Cannot identify"))
      names.push(match[1].trim());
  }
  return [...new Set(names)];
}

export function parsePnpmPendingSkillRequests(output: string): string[] {
  const rows: string[] = [];
  let pendingSection = false;
  let sawSection = false;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/awaiting approval/i.test(line)) {
      pendingSection = true;
      sawSection = true;
      continue;
    }
    if (/^(granted|denied)\b/i.test(line)) {
      pendingSection = false;
      sawSection = true;
      continue;
    }
    if (!/skills/i.test(line) || line.startsWith("hint:")) continue;
    if (!sawSection || pendingSection) rows.push(line);
  }
  return [...new Set(rows)];
}

async function readPnpmWorkspace(
  root: string,
): Promise<Record<string, unknown>> {
  const path = join(root, "pnpm-workspace.yaml");
  if (!existsSync(path)) return {};
  try {
    return (parseYaml(await readFile(path, "utf8")) ?? {}) as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}

async function writePnpmAllowBuild(
  root: string,
  key: string,
  value: boolean,
  removeKeys: string[],
): Promise<void> {
  const path = join(root, "pnpm-workspace.yaml");
  const document = await readPnpmWorkspace(root);
  const current =
    document["allowBuilds"] &&
    typeof document["allowBuilds"] === "object" &&
    !Array.isArray(document["allowBuilds"])
      ? { ...(document["allowBuilds"] as Record<string, unknown>) }
      : {};
  for (const remove of removeKeys) delete current[remove];
  current[key] = value;
  document["allowBuilds"] = current;
  await writeFile(path, stringifyYaml(document), "utf8");
}

function stripPnpmPeerSuffix(key: string): string {
  const index = key.indexOf("(");
  return index >= 0 ? key.slice(0, index) : key;
}

function artifactKindFromSpecifier(
  specifier: string,
): PendingBuild["artifactKind"] {
  if (/^(file|link|workspace):/.test(specifier)) return "local";
  if (/^(git\+|https?:\/\/|git@|github:|gitlab:|bitbucket:)/.test(specifier)) {
    return /(?:tar(?:\.gz)?|codeload)/i.test(specifier) &&
      !specifier.startsWith("git+")
      ? "tarball"
      : "git";
  }
  if (/^\d|^[~^<>=v]/.test(specifier)) return "registry";
  return "unknown";
}

export async function findPnpmApprovalInfo(
  root: string,
  packageName: string,
  version?: string,
): Promise<Pick<PendingBuild, "approvalKey" | "artifactKind">> {
  const path = join(root, "pnpm-lock.yaml");
  if (!existsSync(path))
    return version
      ? { approvalKey: `${packageName}@${version}`, artifactKind: "registry" }
      : {};
  let lock: Record<string, unknown>;
  try {
    lock = (parseYaml(await readFile(path, "utf8")) ?? {}) as Record<
      string,
      unknown
    >;
  } catch {
    return version
      ? { approvalKey: `${packageName}@${version}`, artifactKind: "registry" }
      : {};
  }
  const containers = [lock["packages"], lock["snapshots"]].filter(
    (value): value is Record<string, unknown> =>
      Boolean(value && typeof value === "object" && !Array.isArray(value)),
  );
  const candidates: string[] = [];
  for (const container of containers) {
    for (const rawKey of Object.keys(container)) {
      const key = stripPnpmPeerSuffix(rawKey);
      if (key.startsWith(`${packageName}@`) && !candidates.includes(key))
        candidates.push(key);
    }
  }
  const artifactCandidates = candidates
    .map((key) => ({ key, specifier: key.slice(packageName.length + 1) }))
    .map((entry) => ({
      ...entry,
      kind: artifactKindFromSpecifier(entry.specifier),
    }))
    .filter((entry) => entry.kind && entry.kind !== "registry");
  const exactRegistry = version
    ? candidates.find((key) => key === `${packageName}@${version}`)
    : undefined;
  if (artifactCandidates.length) {
    const artifact =
      artifactCandidates.find((entry) => entry.key.includes(version ?? "\0")) ??
      artifactCandidates[0]!;
    return { approvalKey: artifact.key, artifactKind: artifact.kind! };
  }
  if (exactRegistry)
    return { approvalKey: exactRegistry, artifactKind: "registry" };
  return version
    ? { approvalKey: `${packageName}@${version}`, artifactKind: "registry" }
    : {};
}

async function readPnpmPendingBuildKeys(root: string): Promise<string[]> {
  try {
    const state = JSON.parse(
      await readFile(
        join(root, "node_modules", ".pnpm-workspace-state-v1.json"),
        "utf8",
      ),
    ) as { pendingBuilds?: unknown };
    return Array.isArray(state.pendingBuilds)
      ? state.pendingBuilds.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [];
  } catch {
    return [];
  }
}

export class PnpmApprovalBackend implements ApprovalBackend {
  readonly manager = "pnpm" as const;
  constructor(
    private readonly runner: CommandRunner,
    private readonly configured: readonly string[],
  ) {}

  capability(version?: string): ManagerCapability {
    if (!version)
      return {
        manager: this.manager,
        supported: false,
        mode: "unsupported",
        reason: "pnpm is not available.",
      };
    if (atLeast(version, 11, 0))
      return {
        manager: this.manager,
        supported: true,
        mode: "enforcing",
        version,
      };
    return {
      manager: this.manager,
      supported: false,
      mode: "unsupported",
      version,
      reason: "pnpm approval automation requires pnpm 11 or newer.",
    };
  }

  async listPending(root: ApprovalRoot): Promise<PendingBuild[]> {
    const result = await runConfigured(
      this.runner,
      this.configured,
      ["ignored-builds"],
      {
        cwd: root.path,
        timeoutMs: 30_000,
      },
    );
    const workspace = await readPnpmWorkspace(root.path);
    const allowBuilds =
      workspace["allowBuilds"] &&
      typeof workspace["allowBuilds"] === "object" &&
      !Array.isArray(workspace["allowBuilds"])
        ? (workspace["allowBuilds"] as Record<string, unknown>)
        : {};
    const requested = new Map<string, string | undefined>();
    const addName = (name: string, version?: string) => {
      if (!requested.has(name) || version) requested.set(name, version);
    };
    for (const key of await readPnpmPendingBuildKeys(root.path)) {
      const split = splitNameVersionKey(key);
      addName(split.name, split.version);
    }
    for (const name of parsePnpmIgnoredBuilds(result.stdout)) addName(name);
    for (const [key, value] of Object.entries(allowBuilds)) {
      if (
        typeof value === "string" &&
        value.includes("set this to true or false")
      ) {
        const split = splitNameVersionKey(key);
        addName(split.name, split.version);
      }
    }
    const pending: PendingBuild[] = [];
    for (const [name, version] of requested) {
      const item = await pendingBuild(this.manager, root, name, version);
      const approvalInfo = await findPnpmApprovalInfo(
        root.path,
        name,
        item.version,
      );
      if (approvalInfo.approvalKey) item.approvalKey = approvalInfo.approvalKey;
      if (approvalInfo.artifactKind)
        item.artifactKind = approvalInfo.artifactKind;
      if (item.artifactKind === "git" || item.artifactKind === "tarball") {
        item.warnings.push(
          "Non-registry pnpm artifact: only the exact resolved artifact key is supported; repository-wide trust is intentionally not offered.",
        );
      } else if (item.artifactKind === "local") {
        item.warnings.push(
          "Local/file dependency artifacts are not safely approvable by exact artifact in this release.",
        );
        item.unsupported = true;
      }
      pending.push(item);
    }
    return pending;
  }

  async listSkillRequests(
    root: ApprovalRoot,
    version?: string,
  ): Promise<string[]> {
    if (!atLeast(version, 12, 11)) return [];
    const args = atLeast(version, 12, 30)
      ? ["permissions", "list", "--capability=skills", "--status=pending"]
      : ["permissions", "list"];
    const result = await runConfigured(this.runner, this.configured, args, {
      cwd: root.path,
      timeoutMs: 30_000,
    }).catch(() => undefined);
    if (!result) return [];
    return parsePnpmPendingSkillRequests(result.stdout);
  }

  async approve(
    item: PendingBuild,
    breadth: "exact" | "name",
  ): Promise<ApprovalDecisionResult> {
    if (item.unsupported)
      throw new Error(
        `${item.packageName} is not supported for automated pnpm approval.`,
      );
    const warnings: string[] = [];
    const nonRegistry =
      item.artifactKind === "git" || item.artifactKind === "tarball";
    if (nonRegistry && breadth === "name") {
      throw new Error(
        `${item.packageName} is a non-registry artifact; repository-wide or package-name approval is intentionally not offered.`,
      );
    }
    if (breadth === "exact") {
      const approvalKey =
        item.approvalKey ??
        (item.version ? `${item.packageName}@${item.version}` : undefined);
      if (!approvalKey)
        throw new Error(
          `No exact approval key is known for ${item.packageName}; leaving it pending is safer than broadening trust.`,
        );
      await writePnpmAllowBuild(item.root, approvalKey, true, [
        item.packageName,
      ]);
      const rebuild = await runConfigured(
        this.runner,
        this.configured,
        ["rebuild", item.packageName],
        {
          cwd: item.root,
          timeoutMs: 120_000,
        },
      ).catch((error) => error as Error);
      if (rebuild instanceof Error)
        warnings.push(
          `Approval was written, but pnpm rebuild failed: ${rebuild.message}`,
        );
    } else {
      if (item.artifactKind && item.artifactKind !== "registry") {
        throw new Error(
          `${item.packageName} is not a registry artifact; package-name approval would not enforce the intended artifact boundary.`,
        );
      }
      await runConfigured(
        this.runner,
        this.configured,
        ["approve-builds", item.packageName],
        {
          cwd: item.root,
          timeoutMs: 120_000,
        },
      );
    }
    return { decision: "approved", item, breadth, warnings };
  }

  async deny(item: PendingBuild): Promise<ApprovalDecisionResult> {
    const approvalKey =
      item.approvalKey ??
      (item.version ? `${item.packageName}@${item.version}` : undefined);
    if (approvalKey) {
      await writePnpmAllowBuild(item.root, approvalKey, false, [
        item.packageName,
      ]);
    } else {
      await runConfigured(
        this.runner,
        this.configured,
        ["approve-builds", `!${item.packageName}`],
        {
          cwd: item.root,
          timeoutMs: 30_000,
        },
      );
    }
    return { decision: "denied", item, warnings: [] };
  }
}

export function parseBunUntrusted(
  output: string,
): Array<{ name: string; version?: string; cannotTrustByName: boolean }> {
  const result: Array<{
    name: string;
    version?: string;
    cannotTrustByName: boolean;
  }> = [];
  const lines = output.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index]?.match(/^\.\/node_modules\/(\S+)\s+@?([^\s]+)?/);
    if (!match?.[1]) continue;
    const following = lines.slice(index + 1, index + 4).join("\n");
    result.push({
      name: match[1],
      ...(match[2] ? { version: match[2] } : {}),
      cannotTrustByName: /cannot be trusted by name/i.test(following),
    });
  }
  return result;
}

export class BunApprovalBackend implements ApprovalBackend {
  readonly manager = "bun" as const;
  constructor(
    private readonly runner: CommandRunner,
    private readonly configured: readonly string[],
  ) {}

  capability(version?: string): ManagerCapability {
    if (!version)
      return {
        manager: this.manager,
        supported: false,
        mode: "unsupported",
        reason: "Bun is not available.",
      };
    return {
      manager: this.manager,
      supported: true,
      mode: "enforcing",
      version,
    };
  }

  async prepareRoot(root: string): Promise<void> {
    const path = join(root, "package.json");
    const manifest = (await readJsonFile(path)) ?? {
      name: "pi-extensions",
      private: true,
    };
    if (!("trustedDependencies" in manifest)) {
      manifest["trustedDependencies"] = [];
      await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    }
  }

  async listPending(root: ApprovalRoot): Promise<PendingBuild[]> {
    const result = await runConfigured(
      this.runner,
      this.configured,
      ["pm", "untrusted"],
      {
        cwd: root.path,
        timeoutMs: 30_000,
      },
    );
    const rows = parseBunUntrusted(result.stdout);
    const pending: PendingBuild[] = [];
    for (const row of rows) {
      const warnings = [
        "Bun trust is name-only: trusting this package also trusts future versions of that package name.",
      ];
      if (row.cannotTrustByName)
        warnings.push(
          "Bun reports that this dependency cannot be trusted by name; use manual review.",
        );
      const item = await pendingBuild(
        this.manager,
        root,
        row.name,
        row.version,
        warnings,
      );
      item.unsupported = row.cannotTrustByName;
      pending.push(item);
    }
    return pending;
  }

  async approve(
    item: PendingBuild,
    breadth: "exact" | "name",
  ): Promise<ApprovalDecisionResult> {
    if (item.unsupported)
      throw new Error(
        `${item.packageName} cannot be trusted by name with bun pm trust.`,
      );
    const warnings = [
      "Bun recorded a name-only trust decision; exact-version approval is not enforceable.",
    ];
    if (breadth === "exact")
      warnings.push(
        "The requested exact breadth is advisory metadata only; Bun still trusts by package name.",
      );
    await runConfigured(
      this.runner,
      this.configured,
      ["pm", "trust", item.packageName],
      {
        cwd: item.root,
        timeoutMs: 120_000,
      },
    );
    return { decision: "approved", item, breadth: "name", warnings };
  }

  async deny(item: PendingBuild): Promise<ApprovalDecisionResult> {
    return {
      decision: "denied",
      item,
      warnings: [
        "Bun has no explicit denial list; leaving the package out of trustedDependencies keeps its scripts blocked.",
      ],
    };
  }
}

export async function collectApprovalRoots(
  cwd: string,
  agentDir: string,
  scopes: InstallScope[] = ["user", "project"],
): Promise<ApprovalRoot[]> {
  const roots: ApprovalRoot[] = [];
  for (const scope of scopes) {
    const npmRoot = npmInstallRoot(scope, cwd, agentDir);
    if (existsSync(npmRoot))
      roots.push({ path: npmRoot, scope, kind: "npm-root" });
    const gitRoot = gitInstallRoot(scope, cwd, agentDir);
    if (!existsSync(gitRoot)) continue;
    const checkouts = await findGitCheckouts(gitRoot, 4);
    for (const checkout of checkouts)
      roots.push({ path: checkout, scope, kind: "git-checkout" });
  }
  return roots;
}

async function findGitCheckouts(
  root: string,
  depth: number,
): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string, remaining: number): Promise<void> {
    if (remaining < 0) return;
    if (
      existsSync(join(dir, ".git")) &&
      existsSync(join(dir, "package.json"))
    ) {
      result.push(dir);
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== "node_modules")
        await walk(join(dir, entry.name), remaining - 1);
    }
  }
  await walk(root, depth);
  return result;
}

export function createApprovalBackend(
  manager: string,
  runner: CommandRunner,
  configured: readonly string[],
): ApprovalBackend | undefined {
  if (manager === "npm") return new NpmApprovalBackend(runner, configured);
  if (manager === "pnpm") return new PnpmApprovalBackend(runner, configured);
  if (manager === "bun") return new BunApprovalBackend(runner, configured);
  return undefined;
}

export interface ApprovalInventory {
  manager: string;
  configuredCommand: string[];
  capability: ManagerCapability;
  roots: ApprovalRoot[];
  pending: PendingBuild[];
  skillRequests: string[];
  errors: string[];
}

export async function detectApprovalInventory(options: {
  cwd: string;
  agentDir: string;
  npmCommand?: string[];
  runner?: CommandRunner;
  scopes?: InstallScope[];
}): Promise<ApprovalInventory> {
  const runner = options.runner ?? new NodeCommandRunner();
  const configured = options.npmCommand?.length ? options.npmCommand : ["npm"];
  const managerName = packageManagerFromCommand(configured);
  const roots = await collectApprovalRoots(
    options.cwd,
    options.agentDir,
    options.scopes ?? ["user", "project"],
  );
  const backend = createApprovalBackend(managerName, runner, configured);
  if (!backend) {
    return {
      manager: managerName,
      configuredCommand: [...configured],
      capability: {
        manager: managerName,
        supported: false,
        mode: "unsupported",
        reason: `Pi's effective npmCommand uses unsupported package manager '${managerName}'.`,
      },
      roots,
      pending: [],
      skillRequests: [],
      errors: [],
    };
  }
  const version = await commandVersion(runner, configured);
  const capability = backend.capability(version);
  const pending: PendingBuild[] = [];
  const skillRequests: string[] = [];
  const errors: string[] = [];
  if (capability.supported) {
    for (const root of roots) {
      try {
        if (backend.prepareRoot && root.kind === "npm-root")
          await backend.prepareRoot(root.path);
        pending.push(...(await backend.listPending(root)));
        if (backend.listSkillRequests)
          skillRequests.push(
            ...(await backend.listSkillRequests(root, version)),
          );
      } catch (error) {
        errors.push(
          `${basename(root.path)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return {
    manager: managerName,
    configuredCommand: [...configured],
    capability,
    roots,
    pending,
    skillRequests: [...new Set(skillRequests)],
    errors,
  };
}

export async function decideBuildApproval(options: {
  item: PendingBuild;
  decision: "approve" | "deny";
  breadth: "exact" | "name";
  npmCommand?: string[];
  runner?: CommandRunner;
}): Promise<ApprovalDecisionResult> {
  const runner = options.runner ?? new NodeCommandRunner();
  const configured = options.npmCommand?.length ? options.npmCommand : ["npm"];
  const backend = createApprovalBackend(
    options.item.manager,
    runner,
    configured,
  );
  if (!backend)
    throw new Error(`Unsupported approval manager: ${options.item.manager}`);
  return options.decision === "approve"
    ? backend.approve(options.item, options.breadth)
    : backend.deny(options.item);
}

export interface LegacyInstallRoot {
  root: string;
  scope: InstallScope;
  shape: "npm" | "pnpm" | "bun" | "unknown";
  effectiveManager: string;
  mismatched: boolean;
}

export function detectInstallRootShape(
  root: string,
): LegacyInstallRoot["shape"] {
  if (
    existsSync(join(root, "pnpm-lock.yaml")) ||
    existsSync(join(root, "pnpm-workspace.yaml"))
  )
    return "pnpm";
  if (existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb")))
    return "bun";
  if (existsSync(join(root, "package-lock.json"))) return "npm";
  return existsSync(join(root, "package.json")) ? "unknown" : "unknown";
}

export function detectLegacyInstallRoots(options: {
  cwd: string;
  agentDir: string;
  npmCommand?: string[];
}): LegacyInstallRoot[] {
  const effectiveManager = packageManagerFromCommand(
    options.npmCommand?.length ? options.npmCommand : ["npm"],
  );
  const roots: LegacyInstallRoot[] = [];
  for (const scope of ["user", "project"] as const) {
    const root = npmInstallRoot(scope, options.cwd, options.agentDir);
    if (!existsSync(root)) continue;
    const shape = detectInstallRootShape(root);
    roots.push({
      root,
      scope,
      shape,
      effectiveManager,
      mismatched: shape !== "unknown" && shape !== effectiveManager,
    });
  }
  return roots;
}
