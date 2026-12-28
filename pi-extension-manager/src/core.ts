import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  DefaultPackageManager,
  type PackageManager,
  type ProgressCallback,
  ProjectTrustStore,
  type ResolvedResource,
  SettingsManager,
  getAgentDir,
  hasTrustRequiringProjectResources,
} from "@earendil-works/pi-coding-agent";
import { maxSatisfying, valid } from "semver";

export type InstallScope = "user" | "project";
export type PackageSourceType = "npm" | "git" | "local";

export interface ParsedPackageSource {
  type: PackageSourceType;
  input: string;
  name?: string;
  spec?: string;
  version?: string;
  repo?: string;
  host?: string;
  path?: string;
  ref?: string;
  pinned?: boolean;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(
    command: string,
    args: string[],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ): Promise<CommandResult>;
}

export class CommandError extends Error {
  readonly result: CommandResult;
  constructor(command: string, args: string[], result: CommandResult) {
    super(
      `${command} ${args.join(" ")} failed with exit code ${result.code}: ${(
        result.stderr || result.stdout
      ).slice(-1000)}`,
    );
    this.name = "CommandError";
    this.result = result;
  }
}

export class NodeCommandRunner implements CommandRunner {
  run(
    command: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  ): Promise<CommandResult> {
    return new Promise((resolvePromise, reject) => {
      execFile(
        command,
        args,
        {
          cwd: options.cwd,
          env: options.env ?? process.env,
          timeout: options.timeoutMs ?? 30_000,
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const result = {
            code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          };
          if (error) {
            reject(new CommandError(command, args, result));
            return;
          }
          resolvePromise(result);
        },
      );
    });
  }
}

const exactVersion = (version?: string) => valid(version ?? "") !== null;

export function parsePackageSource(input: string): ParsedPackageSource {
  const source = input.trim();
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
    const name = match?.[1] ?? spec;
    const version = match?.[2];
    return {
      type: "npm",
      input,
      spec,
      name,
      ...(version ? { version } : {}),
      pinned: exactVersion(version),
    };
  }

  const explicitGit =
    source.startsWith("git:") || /^(https?|ssh|git):\/\//i.test(source);
  if (explicitGit) {
    const raw = source.startsWith("git:") ? source.slice(4).trim() : source;
    const split = splitGitRef(raw);
    const scp = split.repo.match(/^git@([^:]+):(.+)$/);
    let host: string;
    let repoPath: string;
    let repo = split.repo;
    const hosted = split.repo.match(/^(github|gitlab|bitbucket):([^/]+\/.+)$/);
    if (hosted?.[1] && hosted[2]) {
      host = `${hosted[1]}.com`;
      repoPath = hosted[2];
      repo = `https://${host}/${repoPath}`;
    } else if (scp) {
      host = scp[1] ?? "";
      repoPath = scp[2] ?? "";
    } else if (/^(https?|ssh|git):\/\//i.test(split.repo)) {
      try {
        const url = new URL(split.repo);
        host = url.hostname;
        repoPath = url.pathname.replace(/^\/+/, "");
      } catch {
        return { type: "local", input, path: source };
      }
    } else {
      const slash = split.repo.indexOf("/");
      const first = slash >= 0 ? split.repo.slice(0, slash) : "";
      const rest = slash >= 0 ? split.repo.slice(slash + 1) : "";
      if (
        source.startsWith("git:") &&
        first &&
        rest &&
        !first.includes(".") &&
        rest.split("/").length === 1
      ) {
        host = "github.com";
        repoPath = split.repo;
        repo = `https://github.com/${split.repo}`;
      } else {
        host = first;
        repoPath = rest;
        if (host && (host.includes(".") || host === "localhost"))
          repo = `https://${split.repo}`;
      }
    }
    repoPath = repoPath.replace(/\.git$/i, "").replace(/^\/+/, "");
    if (host && repoPath.split("/").length >= 2) {
      return {
        type: "git",
        input,
        repo,
        host,
        path: repoPath,
        ...(split.ref ? { ref: split.ref } : {}),
        pinned: Boolean(split.ref),
      };
    }
  }
  return { type: "local", input, path: source };
}

function splitGitRef(value: string): { repo: string; ref?: string } {
  const start = value.indexOf("/") + 1;
  const at = value.indexOf("@", Math.max(0, start));
  if (at < 0) return { repo: value };
  const repo = value.slice(0, at);
  const ref = value.slice(at + 1);
  return repo && ref ? { repo, ref } : { repo: value };
}

export function isProbablyLocalSource(input: string): boolean {
  return (
    input.startsWith(".") ||
    input.startsWith("~") ||
    isAbsolute(input) ||
    /^[A-Za-z]:[\\/]/.test(input) ||
    input.includes(sep)
  );
}

export interface NpmPackageSummary {
  name: string;
  version?: string;
  description?: string;
  keywords?: string[];
  date?: string;
  publisher?: string;
  repository?: string;
  homepage?: string;
}

export interface NpmPackageDetails extends NpmPackageSummary {
  license?: string;
  repository?: string;
  author?: string;
  maintainers?: string[];
  publisher?: string;
  downloadsLastMonth?: number;
  deprecated?: string;
  distTags?: Record<string, string>;
  time?: Record<string, string>;
  versions?: Record<string, unknown>;
  tarball?: string;
  integrity?: string;
  resolvedVersion?: string;
  manifest?: Record<string, unknown>;
}

type FetchLike = typeof fetch;

async function fetchJson<T>(url: string, fetcher: FetchLike): Promise<T> {
  const response = await fetcher(url);
  if (!response.ok)
    throw new Error(`npm registry request failed: HTTP ${response.status}`);
  return (await response.json()) as T;
}

export function npmPiPackageSearchText(query: string): string {
  const terms = query
    .split(/\s+/)
    .filter((term) => term && !/^-?keywords:/i.test(term));
  return ["keywords:pi-package", ...terms].join(" ");
}

export class NpmDiscoveryProvider {
  readonly kind = "npm";
  constructor(private readonly fetcher: FetchLike = fetch) {}

  async search(query: string, limit = 50): Promise<NpmPackageSummary[]> {
    const params = new URLSearchParams({
      text: npmPiPackageSearchText(query),
      size: String(Math.min(250, limit)),
    });
    const data = await fetchJson<{
      objects?: Array<{ package?: NpmPackageSummary }>;
    }>(`https://registry.npmjs.org/-/v1/search?${params}`, this.fetcher);
    return (data.objects ?? [])
      .map((entry) => entry.package)
      .filter((pkg): pkg is NpmPackageSummary => typeof pkg?.name === "string")
      .map((pkg) => {
        const raw = pkg as NpmPackageSummary & {
          publisher?: unknown;
          links?: Record<string, unknown>;
        };
        const publisher = personText(raw.publisher, { includeEmail: false });
        const repository =
          repositoryText(raw.repository) ??
          (typeof raw.links?.["repository"] === "string"
            ? raw.links["repository"]
            : undefined);
        const homepage =
          typeof raw.links?.["homepage"] === "string"
            ? raw.links["homepage"]
            : undefined;
        const keywords = Array.isArray(raw.keywords)
          ? raw.keywords.filter(
              (keyword): keyword is string => typeof keyword === "string",
            )
          : undefined;
        return {
          name: raw.name,
          ...(typeof raw.version === "string" ? { version: raw.version } : {}),
          ...(typeof raw.description === "string"
            ? { description: raw.description }
            : {}),
          ...(keywords?.length ? { keywords } : {}),
          ...(typeof raw.date === "string" ? { date: raw.date } : {}),
          ...(publisher ? { publisher } : {}),
          ...(repository ? { repository } : {}),
          ...(homepage ? { homepage } : {}),
        };
      })
      .slice(0, limit);
  }

  async details(name: string, selector?: string): Promise<NpmPackageDetails> {
    const encoded = encodeURIComponent(name);
    const document = await fetchJson<Record<string, unknown>>(
      `https://registry.npmjs.org/${encoded}`,
      this.fetcher,
    );
    const distTags =
      (document["dist-tags"] as Record<string, string> | undefined) ?? {};
    const versions =
      (document["versions"] as
        | Record<string, Record<string, unknown>>
        | undefined) ?? {};
    const time = (document["time"] as Record<string, string> | undefined) ?? {};
    const resolvedVersion = resolveNpmVersion(
      selector,
      distTags,
      Object.keys(versions),
    );
    const manifest = resolvedVersion ? versions[resolvedVersion] : undefined;
    const dist = manifest?.["dist"] as Record<string, unknown> | undefined;
    const license =
      typeof manifest?.["license"] === "string"
        ? manifest["license"]
        : typeof document["license"] === "string"
          ? document["license"]
          : undefined;
    const repositoryValue = manifest?.["repository"] ?? document["repository"];
    const authorValue = manifest?.["author"] ?? document["author"];
    const publisher = personText(manifest?.["_npmUser"]);
    let downloadsLastMonth: number | undefined;
    const downloads = await fetchJson<{ downloads?: unknown }>(
      `https://api.npmjs.org/downloads/point/last-month/${encoded}`,
      this.fetcher,
    ).catch(() => undefined);
    if (downloads && typeof downloads.downloads === "number") {
      downloadsLastMonth = downloads.downloads;
    }
    return {
      name,
      ...(typeof document["description"] === "string"
        ? { description: document["description"] }
        : {}),
      ...(Array.isArray(document["keywords"])
        ? {
            keywords: document["keywords"].filter(
              (x): x is string => typeof x === "string",
            ),
          }
        : {}),
      distTags,
      time,
      versions,
      ...(license ? { license } : {}),
      ...(repositoryText(repositoryValue)
        ? { repository: repositoryText(repositoryValue)! }
        : {}),
      ...(personText(authorValue) ? { author: personText(authorValue)! } : {}),
      ...(publisher ? { publisher } : {}),
      ...(downloadsLastMonth !== undefined ? { downloadsLastMonth } : {}),
      ...(peopleText(document["maintainers"])
        ? { maintainers: peopleText(document["maintainers"])! }
        : {}),
      ...(typeof manifest?.["deprecated"] === "string"
        ? { deprecated: manifest["deprecated"] }
        : {}),
      ...(resolvedVersion ? { resolvedVersion } : {}),
      ...(typeof dist?.["tarball"] === "string"
        ? { tarball: dist["tarball"] }
        : {}),
      ...(typeof dist?.["integrity"] === "string"
        ? { integrity: dist["integrity"] }
        : {}),
      ...(manifest ? { manifest } : {}),
    };
  }
}

function repositoryText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { url?: unknown }).url === "string"
  ) {
    return (value as { url: string }).url;
  }
  return undefined;
}

function personText(
  value: unknown,
  options: { includeEmail?: boolean } = {},
): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const person = value as {
      name?: unknown;
      username?: unknown;
      email?: unknown;
    };
    const displayName =
      typeof person.name === "string"
        ? person.name
        : typeof person.username === "string"
          ? person.username
          : undefined;
    if (displayName) {
      return options.includeEmail !== false && typeof person.email === "string"
        ? `${displayName} <${person.email}>`
        : displayName;
    }
  }
  return undefined;
}

function peopleText(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const people = value
    .map((person) => personText(person))
    .filter((x): x is string => Boolean(x));
  return people.length ? people : undefined;
}

export function resolveNpmVersion(
  selector: string | undefined,
  distTags: Record<string, string>,
  versions: string[],
): string | undefined {
  if (!selector) return distTags["latest"] ?? versions.sort().at(-1);
  if (distTags[selector]) return distTags[selector];
  if (exactVersion(selector) && versions.includes(selector)) return selector;
  return maxSatisfying(versions, selector) ?? undefined;
}

export interface LifecycleScript {
  hook: string;
  command: string;
}

export interface ArtifactInspection {
  packageName?: string;
  packageVersion?: string;
  manifest?: Record<string, unknown>;
  pi?: Record<string, unknown>;
  scripts: LifecycleScript[];
  dependencies: Record<string, string>;
  files: string[];
  commit?: string;
  warnings: string[];
}

interface TarEntry {
  path: string;
  type: string;
  content?: Buffer;
}

function tarString(buffer: Buffer, start: number, length: number): string {
  return buffer
    .subarray(start, start + length)
    .toString("utf8")
    .replace(/\0.*$/s, "");
}

function parseTarSize(buffer: Buffer): number {
  const text = tarString(buffer, 124, 12).trim();
  return Number.parseInt(text || "0", 8);
}

function parsePax(content: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let rest = content.toString("utf8");
  while (rest.length) {
    const space = rest.indexOf(" ");
    if (space < 0) break;
    const length = Number.parseInt(rest.slice(0, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = rest.slice(space + 1, length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1);
    rest = rest.slice(length);
  }
  return result;
}

export function parseTarballEntries(
  tarball: Buffer,
): Array<{ path: string; type: string; content?: Buffer }> {
  const tar = gunzipSync(tarball);
  const entries: TarEntry[] = [];
  let offset = 0;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseTarSize(header);
    const type = tarString(header, 156, 1) || "0";
    const contentStart = offset + 512;
    const content = tar.subarray(contentStart, contentStart + size);
    if (type === "x") {
      pax = { ...pax, ...parsePax(content) };
    } else if (type === "L") {
      longName = content.toString("utf8").replace(/\0.*$/s, "");
    } else {
      const path = pax["path"] ?? longName ?? tarString(header, 0, 100);
      entries.push({
        path,
        type,
        ...(type === "0" || type === "" ? { content } : {}),
      });
      pax = {};
      longName = undefined;
    }
    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function inspectTarballEntries(
  entries: Array<{ path: string; type: string; content?: Buffer }>,
): ArtifactInspection {
  const normalized = entries.map((entry) => ({
    ...entry,
    path: entry.path.replace(/^\.\//, "").replace(/^package\//, ""),
  }));
  const manifestEntry = normalized.find(
    (entry) => entry.path === "package.json" && entry.content,
  );
  const manifest = manifestEntry?.content
    ? (JSON.parse(manifestEntry.content.toString("utf8")) as Record<
        string,
        unknown
      >)
    : undefined;
  const files = normalized
    .filter((entry) => entry.type === "0" || entry.type === "")
    .map((entry) => entry.path)
    .filter(Boolean)
    .sort();
  return inspectionFromManifest(manifest, files, []);
}

export function inspectionFromManifest(
  manifest: Record<string, unknown> | undefined,
  files: string[],
  warnings: string[],
): ArtifactInspection {
  const scripts =
    manifest?.["scripts"] &&
    typeof manifest["scripts"] === "object" &&
    !Array.isArray(manifest["scripts"])
      ? Object.entries(manifest["scripts"] as Record<string, unknown>)
          .filter(
            ([hook, command]) =>
              ["preinstall", "install", "postinstall", "prepare"].includes(
                hook,
              ) && typeof command === "string",
          )
          .map(([hook, command]) => ({ hook, command: command as string }))
      : [];
  const dependencies =
    manifest?.["dependencies"] &&
    typeof manifest["dependencies"] === "object" &&
    !Array.isArray(manifest["dependencies"])
      ? Object.fromEntries(
          Object.entries(
            manifest["dependencies"] as Record<string, unknown>,
          ).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};
  return {
    ...(typeof manifest?.["name"] === "string"
      ? { packageName: manifest["name"] }
      : {}),
    ...(typeof manifest?.["version"] === "string"
      ? { packageVersion: manifest["version"] }
      : {}),
    ...(manifest ? { manifest } : {}),
    ...(manifest?.["pi"] &&
    typeof manifest["pi"] === "object" &&
    !Array.isArray(manifest["pi"])
      ? { pi: manifest["pi"] as Record<string, unknown> }
      : {}),
    scripts,
    dependencies,
    files,
    warnings,
  };
}

function verifyIntegrity(tarball: Buffer, integrity?: string): void {
  if (!integrity) return;
  const [algorithm, expected] = integrity.split("-", 2);
  if (
    !algorithm ||
    !expected ||
    !["sha512", "sha1", "sha256"].includes(algorithm)
  )
    return;
  const actual = createHash(algorithm).update(tarball).digest("base64");
  if (actual !== expected)
    throw new Error(`npm tarball integrity mismatch for ${algorithm}`);
}

export async function inspectNpmTarball(
  details: NpmPackageDetails,
  fetcher: FetchLike = fetch,
): Promise<ArtifactInspection> {
  if (!details.tarball)
    throw new Error(`No tarball URL is known for ${details.name}`);
  const response = await fetcher(details.tarball);
  if (!response.ok)
    throw new Error(`npm tarball download failed: HTTP ${response.status}`);
  const tarball = Buffer.from(await response.arrayBuffer());
  verifyIntegrity(tarball, details.integrity);
  return inspectTarballEntries(parseTarballEntries(tarball));
}

async function listFiles(root: string, limit = 500): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (result.length >= limit || depth > 6) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (["node_modules", ".git", ".hg", ".svn"].includes(entry.name))
        continue;
      const full = join(dir, entry.name);
      const relative = full
        .slice(root.length + 1)
        .split(sep)
        .join("/");
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        result.push(relative);
        if (result.length >= limit) return;
      }
    }
  }
  await walk(root, 0);
  return result.sort();
}

export async function inspectLocalArtifact(
  path: string,
): Promise<ArtifactInspection> {
  const root = resolve(path);
  const info = await stat(root).catch(() => undefined);
  if (!info) throw new Error(`Local package path does not exist: ${path}`);
  if (info.isFile()) {
    return inspectionFromManifest(undefined, [basename(root)], []);
  }
  const files = await listFiles(root);
  const warnings =
    files.length >= 500 ? ["File listing truncated at 500 entries."] : [];
  const manifest = existsSync(join(root, "package.json"))
    ? (JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<
        string,
        unknown
      >)
    : undefined;
  if (!manifest) warnings.push("No package.json manifest found.");
  return inspectionFromManifest(manifest, files, warnings);
}

export async function inspectGitArtifact(
  source: ParsedPackageSource,
  runner: CommandRunner,
): Promise<ArtifactInspection> {
  if (source.type !== "git" || !source.repo)
    throw new Error("Not a git package source");
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-git-inspect-"));
  const args = ["clone", "--quiet", "--depth", "1"];
  if (source.ref) args.push("--branch", source.ref);
  args.push(source.repo, root);
  try {
    await runner.run("git", args, {
      timeoutMs: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    if (!source.ref) throw error;
    await runner.run("git", ["clone", "--quiet", source.repo, root], {
      timeoutMs: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    await runner.run("git", ["checkout", "--quiet", source.ref], {
      cwd: root,
      timeoutMs: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  }
  const inspection = await inspectLocalArtifact(root);
  const head = await runner
    .run("git", ["rev-parse", "HEAD"], { cwd: root, timeoutMs: 10_000 })
    .catch(() => undefined);
  return {
    ...inspection,
    ...(head?.stdout.trim() ? { commit: head.stdout.trim() } : {}),
  };
}

export interface TrustReview {
  source: ParsedPackageSource;
  installSource: string;
  registry?: NpmPackageDetails;
  artifact: ArtifactInspection;
  warnings: string[];
}

export async function buildTrustReview(
  input: string,
  options: {
    cwd: string;
    runner?: CommandRunner;
    fetcher?: FetchLike;
    discovery?: NpmDiscoveryProvider;
  },
): Promise<TrustReview> {
  const parsed = parsePackageSource(input);
  const warnings: string[] = [];
  if (parsed.type === "npm" && parsed.name) {
    const discovery =
      options.discovery ?? new NpmDiscoveryProvider(options.fetcher ?? fetch);
    const registry = await discovery.details(parsed.name, parsed.version);
    if (!registry.resolvedVersion)
      throw new Error(
        `Could not resolve npm package version for ${parsed.spec ?? parsed.name}`,
      );
    const artifact = await inspectNpmTarball(
      registry,
      options.fetcher ?? fetch,
    );
    return {
      source: parsed,
      installSource: `npm:${registry.name}@${registry.resolvedVersion}`,
      registry,
      artifact,
      warnings,
    };
  }
  if (parsed.type === "git") {
    const artifact = await inspectGitArtifact(
      parsed,
      options.runner ?? new NodeCommandRunner(),
    );
    return {
      source: parsed,
      installSource: artifact.commit
        ? `git:${parsed.repo}@${artifact.commit}`
        : input,
      artifact,
      warnings: artifact.commit
        ? artifact.warnings
        : [
            "The reviewed git commit could not be determined; installation cannot be pinned to the reviewed artifact.",
            ...artifact.warnings,
          ],
    };
  }
  const localPath = resolve(options.cwd, parsed.path ?? input);
  const artifact = await inspectLocalArtifact(localPath);
  return {
    source: { ...parsed, path: localPath },
    installSource: input,
    artifact,
    warnings: [
      "Local sources are live paths; their contents may change after this review.",
      ...artifact.warnings,
    ],
  };
}

export type ConfiguredPackageInfo = ReturnType<
  PackageManager["listConfiguredPackages"]
>[number];

export interface ResolvedResourceInfo {
  path: string;
  enabled: boolean;
  source: string;
  scope: string;
  origin: string;
  packageRoot?: string;
}

export interface ResolvedCatalogInfo {
  extensions: ResolvedResourceInfo[];
  skills: ResolvedResourceInfo[];
  prompts: ResolvedResourceInfo[];
  themes: ResolvedResourceInfo[];
  installFailures: Array<{ source: string; scope: string; message: string }>;
}

export interface PackageUpdateInfo {
  source: string;
  displayName: string;
  type: "npm" | "git";
  scope: InstallScope;
}

type PackageManagerLike = PackageManager & {
  checkForAvailableUpdates(): Promise<PackageUpdateInfo[]>;
};

export class PiPackageLifecycle {
  constructor(
    private readonly packages: PackageManagerLike,
    private readonly settings: SettingsManager,
  ) {}

  list(): ConfiguredPackageInfo[] {
    return this.packages.listConfiguredPackages();
  }

  async install(source: string, scope: InstallScope): Promise<void> {
    await this.packages.installAndPersist(source, {
      local: scope === "project",
    });
    await this.settings.flush();
  }

  async installReviewed(
    requestedSource: string,
    installSource: string,
    scope: InstallScope,
  ): Promise<void> {
    await this.packages.installAndPersist(installSource, {
      local: scope === "project",
    });
    if (installSource !== requestedSource) {
      const writer = this.packages as unknown as {
        addSourceToSettings?: (
          source: string,
          options?: { local?: boolean },
        ) => boolean;
      };
      if (typeof writer.addSourceToSettings !== "function") {
        throw new Error(
          "Pi package manager cannot retain the requested mutable source after pinned installation.",
        );
      }
      writer.addSourceToSettings(requestedSource, {
        local: scope === "project",
      });
    }
    await this.settings.flush();
  }

  async remove(source: string, scope: InstallScope): Promise<boolean> {
    const removed = await this.packages.removeAndPersist(source, {
      local: scope === "project",
    });
    await this.settings.flush();
    return removed;
  }

  async update(source?: string): Promise<void> {
    await this.packages.update(source);
    await this.settings.flush();
  }

  async resolveCatalog(): Promise<ResolvedCatalogInfo> {
    const resolved = await this.packages.resolve(async () => "skip");
    const convert = (items: ResolvedResource[]): ResolvedResourceInfo[] =>
      items.map((item) => ({
        path: item.path,
        enabled: item.enabled,
        source: item.metadata.source,
        scope: item.metadata.scope,
        origin: item.metadata.origin,
        ...(item.metadata.packageRoot
          ? { packageRoot: item.metadata.packageRoot }
          : {}),
      }));
    return {
      extensions: convert(resolved.extensions),
      skills: convert(resolved.skills),
      prompts: convert(resolved.prompts),
      themes: convert(resolved.themes),
      installFailures: resolved.installFailures ?? [],
    };
  }

  getInstalledPath(source: string, scope: InstallScope): string | undefined {
    return this.packages.getInstalledPath(source, scope);
  }

  checkForAvailableUpdates(): Promise<PackageUpdateInfo[]> {
    return this.packages.checkForAvailableUpdates();
  }

  setProgressCallback(callback: ProgressCallback | undefined): void {
    this.packages.setProgressCallback(callback);
  }

  getNpmCommand(): string[] {
    return this.settings.getNpmCommand() ?? ["npm"];
  }

  async setNpmCommand(command: string[] | undefined): Promise<void> {
    this.settings.setNpmCommand(command);
    await this.settings.flush();
  }
}

export function createPiPackageLifecycle(options: {
  cwd: string;
  agentDir?: string;
  projectTrusted?: boolean;
}): PiPackageLifecycle {
  const agentDir = options.agentDir ?? getAgentDir();
  const projectTrusted =
    options.projectTrusted ??
    (hasTrustRequiringProjectResources(options.cwd)
      ? new ProjectTrustStore(agentDir).get(options.cwd) === true
      : true);
  const settings = SettingsManager.create(options.cwd, agentDir, {
    projectTrusted,
  });
  const packages = new DefaultPackageManager({
    cwd: options.cwd,
    agentDir,
    settingsManager: settings,
    commandOutput: "capture",
  });
  return new PiPackageLifecycle(packages, settings);
}

export function npmInstallRoot(
  scope: InstallScope,
  cwd: string,
  agentDir: string,
): string {
  return scope === "project" ? join(cwd, ".pi", "npm") : join(agentDir, "npm");
}

export function gitInstallRoot(
  scope: InstallScope,
  cwd: string,
  agentDir: string,
): string {
  return scope === "project" ? join(cwd, ".pi", "git") : join(agentDir, "git");
}

export async function readJsonFile(
  path: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export async function writeJsonFile(
  path: string,
  value: unknown,
): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function packageManagerFromCommand(command: readonly string[]): string {
  const normalize = (value: string) =>
    basename(value).replace(/\.(cmd|exe)$/i, "");
  const supported = new Set(["npm", "pnpm", "bun"]);
  const direct = normalize(command[0] ?? "npm");
  const separator = command.lastIndexOf("--");
  if (separator >= 0 && command[separator + 1])
    return normalize(command[separator + 1]!);
  if (supported.has(direct)) return direct;
  const wrapped = [
    ...new Set(command.map(normalize).filter((part) => supported.has(part))),
  ];
  return wrapped[0] ?? direct;
}
