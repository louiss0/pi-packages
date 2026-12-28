import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MultiSelect } from "@code-fixer-23/pi-form-components";
import type {
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import {
  Container,
  SelectList,
  type SelectItem,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  NpmDiscoveryProvider,
  PiPackageLifecycle,
  buildTrustReview,
  npmInstallRoot,
  readJsonFile,
  type TrustReview,
} from "./core";
import {
  decideBuildApproval,
  detectApprovalInventory,
  detectLegacyInstallRoots,
  type PendingBuild,
} from "./approvals";
import {
  appendHistory,
  detectOldPlugin,
  formatHistoryEvent,
  readHistory,
  readPreferences,
  readUpdateMonitorState,
  shouldRunDailyCheck,
  writePiSelfUpdateEnabled,
  writeUpdateMonitorEnabled,
  writeUpdateMonitorState,
} from "./state";
import {
  evaluateFiredOutcome,
  evaluatePiRelease,
  fetchLatestPiRelease,
  isPiUpdateInFlight,
  piSelfUpdateLogPath,
  type PiSelfUpdateVerdict,
  readPiSelfUpdateState,
  startPiSelfUpdate,
  writePiSelfUpdateState,
} from "./self-update";
import {
  executeTransformation,
  planTransformation,
  transformTypeFromFlags,
  type TransformResourceType,
} from "./transform";

export interface CommandServices {
  lifecycle: PiPackageLifecycle;
  cwd: string;
  agentDir: string;
}

type Ctx = ExtensionCommandContext;

function notify(
  ctx: Ctx,
  message: string,
  type: "info" | "warning" | "error" = "info",
): void {
  ctx.ui.notify(message, type);
}

function tokens(args: string): string[] {
  return (
    args
      .match(/(?:[^\s"]+|"[^"]*")+/g)
      ?.map((part) => part.replace(/^"|"$/g, "")) ?? []
  );
}

function scopeFrom(tokens: string[]): "user" | "project" {
  return tokens.includes("--project") || tokens.includes("-p")
    ? "project"
    : "user";
}

function positional(tokens: string[]): string[] {
  return tokens.filter((token) => !token.startsWith("-"));
}

function resourceEntries(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value))
    return value.filter((entry): entry is string => typeof entry === "string");
  if (value && typeof value === "object")
    return Object.keys(value as Record<string, unknown>);
  return [];
}

function formatReview(review: TrustReview): string {
  const lines: string[] = [];
  const registry = review.registry;
  const artifact = review.artifact;
  lines.push(`Source: ${review.source.input}`);
  lines.push(`Type: ${review.source.type}`);
  if (review.installSource !== review.source.input)
    lines.push(`Install artifact: ${review.installSource}`);
  if (registry?.resolvedVersion)
    lines.push(`Resolved: ${registry.name}@${registry.resolvedVersion}`);
  if (artifact.commit) lines.push(`Commit: ${artifact.commit}`);
  if (artifact.packageName)
    lines.push(
      `Package: ${artifact.packageName}${artifact.packageVersion ? `@${artifact.packageVersion}` : ""}`,
    );
  if (registry?.description) lines.push(`Description: ${registry.description}`);
  if (registry?.license) lines.push(`License: ${registry.license}`);
  if (registry?.repository) lines.push(`Repository: ${registry.repository}`);
  if (registry?.author) lines.push(`Author: ${registry.author}`);
  if (registry?.publisher) lines.push(`Publisher: ${registry.publisher}`);
  if (registry?.maintainers?.length)
    lines.push(`Maintainers: ${registry.maintainers.join(", ")}`);
  if (registry?.downloadsLastMonth !== undefined)
    lines.push(`Downloads last month: ${registry.downloadsLastMonth}`);
  const published = registry?.resolvedVersion
    ? registry.time?.[registry.resolvedVersion]
    : undefined;
  if (published) {
    const ageDays = Math.max(
      0,
      Math.floor((Date.now() - Date.parse(published)) / 86_400_000),
    );
    lines.push(
      `Published: ${published}${Number.isFinite(ageDays) ? ` (${ageDays} days ago)` : ""}`,
    );
  }
  if (registry?.deprecated) lines.push(`DEPRECATED: ${registry.deprecated}`);
  const resources = artifact.pi
    ? Object.keys(artifact.pi).filter((key) =>
        ["extensions", "skills", "prompts", "themes"].includes(key),
      )
    : [];
  lines.push(
    `Declared Pi resources: ${resources.length ? resources.join(", ") : "conventional/none declared"}`,
  );
  for (const resourceType of resources) {
    const entries = resourceEntries(artifact.pi?.[resourceType]);
    if (entries.length)
      lines.push(
        `  ${resourceType}: ${entries.slice(0, 12).join(", ")}${entries.length > 12 ? `, +${entries.length - 12} more` : ""}`,
      );
  }
  const dependencies = Object.entries(artifact.dependencies);
  lines.push(`Dependencies: ${dependencies.length}`);
  if (dependencies.length) {
    lines.push(
      `  ${dependencies
        .slice(0, 12)
        .map(([name, spec]) => `${name}@${spec}`)
        .join(
          ", ",
        )}${dependencies.length > 12 ? `, +${dependencies.length - 12} more` : ""}`,
    );
  }
  lines.push(
    `Files inspected: ${artifact.files.length}${artifact.files.length >= 500 ? " (truncated)" : ""}`,
  );
  if (artifact.scripts.length) {
    lines.push("Lifecycle scripts:");
    for (const script of artifact.scripts)
      lines.push(`  [${script.hook}] ${script.command}`);
  } else {
    lines.push("Lifecycle scripts: none declared");
  }
  if (review.warnings.length)
    lines.push(
      `Warnings:\n${review.warnings.map((warning) => `  - ${warning}`).join("\n")}`,
    );
  return lines.join("\n");
}

function formatPending(item: PendingBuild, index?: number): string {
  const prefix = index === undefined ? "" : `${index + 1}. `;
  const scripts = item.scripts.length
    ? item.scripts
        .map((script) => `   [${script.hook}] ${script.command}`)
        .join("\n")
    : "   (script text unavailable)";
  return `${prefix}${item.packageName}${item.version ? `@${item.version}` : ""} (${item.manager}, ${item.scope}, ${item.rootKind}${item.artifactKind ? `, ${item.artifactKind}` : ""})${item.approvalKey ? `\n   approval key: ${item.approvalKey}` : ""}\n${scripts}${
    item.warnings.length ? `\nWarnings: ${item.warnings.join(" ")}` : ""
  }${item.skillRequests?.length ? `\npnpm agent-skill approval is pending but deferred in this release: ${item.skillRequests.join("; ")}` : ""}`;
}

async function ensureLegacyConsent(
  ctx: Ctx,
  services: CommandServices,
  scope: "user" | "project",
): Promise<boolean> {
  const legacy = detectLegacyInstallRoots({
    cwd: services.cwd,
    agentDir: services.agentDir,
    npmCommand: services.lifecycle.getNpmCommand(),
  }).filter((entry) => entry.scope === scope && entry.mismatched);
  if (!legacy.length) return true;
  const entry = legacy[0]!;
  const message = `Legacy install root detected: ${entry.root} is ${entry.shape}-shaped, but Pi's effective npmCommand uses ${entry.effectiveManager}.`;
  if (entry.shape === "pnpm" && entry.effectiveManager === "npm") {
    if (!ctx.hasUI) {
      notify(
        ctx,
        `${message} Refusing to mutate packages until npmCommand is corrected.`,
        "error",
      );
      return false;
    }
    const choice = await ctx.ui.select(message, [
      "Configure Pi to use pnpm",
      "Continue in npm mode with warnings",
      "Cancel",
    ]);
    if (choice === "Configure Pi to use pnpm") {
      await services.lifecycle.setNpmCommand(["pnpm"]);
      await appendHistory(services.agentDir, {
        action: "configure-npm-command",
        outcome: "success",
        scope,
        message: "npmCommand set to pnpm after legacy install-root prompt",
      });
      notify(ctx, "Pi npmCommand is now ['pnpm'].", "info");
      return true;
    }
    if (choice === "Continue in npm mode with warnings") return true;
    return false;
  }
  notify(ctx, message, "warning");
  return true;
}

async function prepareManagerRoot(
  ctx: Ctx,
  services: CommandServices,
  scope: "user" | "project",
): Promise<void> {
  const command = services.lifecycle.getNpmCommand();
  if (
    !command.some(
      (part) => /(?:^|[\\/])bun(?:\.cmd|\.exe)?$/i.test(part) || part === "bun",
    )
  )
    return;
  const root = npmInstallRoot(scope, services.cwd, services.agentDir);
  await mkdir(root, { recursive: true });
  const packageJson = join(root, "package.json");
  const manifest = existsSync(packageJson)
    ? await readJsonFile(packageJson)
    : { name: "pi-extensions", private: true };
  if (manifest && !("trustedDependencies" in manifest)) {
    manifest["trustedDependencies"] = [];
    await writeFile(
      packageJson,
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    notify(
      ctx,
      `Initialized Bun managed root with trustedDependencies: [] so curated defaults cannot bypass review: ${root}`,
      "warning",
    );
  }
}

async function reviewBeforeInstall(
  ctx: Ctx,
  source: string,
  yes: boolean,
): Promise<string | undefined> {
  const review = await buildTrustReview(source, { cwd: ctx.cwd });
  notify(
    ctx,
    `Trust review\n${formatReview(review)}`,
    review.warnings.length ? "warning" : "info",
  );
  if (yes) return review.installSource;
  if (!ctx.hasUI) {
    notify(
      ctx,
      "Installation requires explicit acceptance in non-interactive mode. Re-run with --yes after reviewing the output.",
      "warning",
    );
    return undefined;
  }
  return (await ctx.ui.confirm(
    "Install package?",
    "Review the artifact evidence above. Install this package?",
  ))
    ? review.installSource
    : undefined;
}

async function selectPendingInteractive(
  ctx: Ctx,
  pending: PendingBuild[],
): Promise<PendingBuild[]> {
  if (!pending.length || !ctx.hasUI) return [];
  if (ctx.mode === "tui") {
    const items = pending.map((item, index) => ({
      value: String(index),
      label: `${item.packageName}${item.version ? `@${item.version}` : ""}`,
      description: `${item.manager} ${item.scope} ${item.rootKind}`,
    }));
    const selected = await ctx.ui.custom<string[] | null>(
      (tui, theme, _keys, done) =>
        new MultiSelect(
          "Select build approvals",
          { title: "Select builds to decide", items },
          tui,
          theme,
          done,
        ),
    );
    return (selected ?? [])
      .map((value) => pending[Number(value)]!)
      .filter(Boolean);
  }
  const lines = pending
    .map((item, index) => formatPending(item, index))
    .join("\n\n");
  notify(ctx, `Pending build approvals\n${lines}`, "warning");
  const answer = await ctx.ui.input(
    "Approve/deny which entries?",
    "Comma-separated numbers, or empty to decide later",
  );
  if (!answer) return [];
  return answer
    .split(",")
    .map((part) => pending[Number(part.trim()) - 1]!)
    .filter(Boolean);
}

async function decidePending(
  ctx: Ctx,
  services: CommandServices,
  pending: PendingBuild[],
): Promise<void> {
  if (!pending.length) return;
  const selected = await selectPendingInteractive(ctx, pending);
  if (!selected.length) {
    notify(
      ctx,
      "Build approval left pending. Use /extmgr approvals later.",
      "info",
    );
    return;
  }
  for (const item of selected) {
    notify(ctx, `Review build scripts\n${formatPending(item)}`, "warning");
    const nonRegistry =
      item.manager === "pnpm" &&
      (item.artifactKind === "git" ||
        item.artifactKind === "tarball" ||
        item.artifactKind === "local");
    const action = await ctx.ui.select(`Decision for ${item.packageName}`, [
      "Approve exact version/artifact where supported",
      ...(nonRegistry ? [] : ["Approve package name"]),
      "Deny scripts",
      "Leave pending",
    ]);
    if (!action || action === "Leave pending") continue;
    const decision = action === "Deny scripts" ? "deny" : "approve";
    const breadth = action === "Approve package name" ? "name" : "exact";
    try {
      const result = await decideBuildApproval({
        item,
        decision,
        breadth,
        npmCommand: services.lifecycle.getNpmCommand(),
      });
      await appendHistory(services.agentDir, {
        action: "build-approval",
        outcome: "success",
        scope: item.scope,
        manager: item.manager,
        source: item.packageName,
        decision: result.decision,
        breadth: result.breadth ?? breadth,
        metadata: { rootKind: item.rootKind, version: item.version },
      });
      notify(
        ctx,
        `${result.decision === "approved" ? "Approved" : "Denied"} ${item.packageName}.${result.warnings.length ? `\n${result.warnings.join("\n")}` : ""}`,
        result.warnings.length ? "warning" : "info",
      );
    } catch (error) {
      await appendHistory(services.agentDir, {
        action: "build-approval",
        outcome: "failure",
        scope: item.scope,
        manager: item.manager,
        source: item.packageName,
        message: error instanceof Error ? error.message : String(error),
      });
      notify(
        ctx,
        `Approval decision failed for ${item.packageName}: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  }
}

async function inspectAndOfferApprovals(
  ctx: Ctx,
  services: CommandServices,
  scopes: Array<"user" | "project">,
): Promise<void> {
  const inventory = await detectApprovalInventory({
    cwd: services.cwd,
    agentDir: services.agentDir,
    npmCommand: services.lifecycle.getNpmCommand(),
    scopes,
  });
  for (const error of inventory.errors)
    notify(ctx, `Approval detection error: ${error}`, "warning");
  if (inventory.capability.mode === "advisory")
    notify(
      ctx,
      inventory.capability.reason ?? "npm approval is advisory.",
      "warning",
    );
  if (!inventory.capability.supported)
    notify(
      ctx,
      inventory.capability.reason ?? "Build approval unsupported.",
      "warning",
    );
  if (inventory.skillRequests.length) {
    notify(
      ctx,
      `pnpm agent-skill approval requests were detected but are deferred in this release:\n${inventory.skillRequests.join("\n")}`,
      "warning",
    );
  }
  if (inventory.pending.length)
    await decidePending(ctx, services, inventory.pending);
}

async function transformInstallCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
  type: TransformResourceType,
): Promise<void> {
  const parts = positional(args).filter((part) => part !== "install");
  const input = parts[0];
  if (!input) {
    notify(
      ctx,
      `Usage: /extmgr install <resource-file> [target-folder] --${type}-to-package [--project]`,
      "info",
    );
    return;
  }
  const scope = scopeFrom(args);
  const result = await planTransformation({
    type,
    input,
    target: parts[1],
    cwd: services.cwd,
    agentDir: services.agentDir,
  });
  if (!result.ok) {
    notify(ctx, result.reason, "error");
    return;
  }
  const { plan } = result;
  try {
    const outcome = await executeTransformation(plan);
    await services.lifecycle.install(plan.targetDir, scope);
    await appendHistory(services.agentDir, {
      action: `transform-${type}-install`,
      outcome: "success",
      source: plan.targetDir,
      scope,
      metadata: {
        input: plan.inputPath,
        moved: outcome.moved.length,
        compose: plan.compose,
      },
    });
    const lines = [
      plan.compose
        ? `Added ${type} ${plan.resourceName} to package ${plan.targetDir}.`
        : `Transformed ${plan.inputPath} into package ${plan.targetDir}.`,
      ...outcome.moved.map((entry) => `  moved: ${entry}`),
      `Installed in ${scope} scope. Use /reload to apply.`,
    ];
    notify(ctx, lines.join("\n"), "info");
  } catch (error) {
    await appendHistory(services.agentDir, {
      action: `transform-${type}-install`,
      outcome: "failure",
      source: plan.targetDir,
      scope,
      message: error instanceof Error ? error.message : String(error),
    });
    notify(
      ctx,
      `Transformation failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

async function installCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const transformType = transformTypeFromFlags(args);
  if (transformType) {
    await transformInstallCommand(ctx, services, args, transformType);
    return;
  }
  const parts = positional(args).filter((part) => part !== "install");
  const source = parts[0];
  if (!source) {
    notify(
      ctx,
      "Usage: /extmgr install <npm:|git:|local-source> [--project] [--yes]\n" +
        "   or: /extmgr install <resource-file> [target-folder] --extension-to-package|--skill-to-package|--prompt-to-package [--project]",
      "info",
    );
    return;
  }
  const scope = scopeFrom(args);
  if (!(await ensureLegacyConsent(ctx, services, scope))) return;
  await prepareManagerRoot(ctx, services, scope);
  const installSource = await reviewBeforeInstall(
    ctx,
    source,
    args.includes("--yes"),
  );
  if (!installSource) return;
  services.lifecycle.setProgressCallback((event) => {
    if (event.message)
      notify(ctx, event.message, event.type === "error" ? "error" : "info");
  });
  try {
    await services.lifecycle.installReviewed(source, installSource, scope);
    await appendHistory(services.agentDir, {
      action: "install",
      outcome: "success",
      source,
      scope,
      metadata: { installSource },
    });
    notify(
      ctx,
      `Installed ${source} in ${scope} scope.${installSource !== source ? ` Reviewed artifact: ${installSource}` : ""}`,
      "info",
    );
  } catch (error) {
    await appendHistory(services.agentDir, {
      action: "install",
      outcome: "failure",
      source,
      scope,
      message: error instanceof Error ? error.message : String(error),
    });
    notify(
      ctx,
      `Install failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    return;
  } finally {
    services.lifecycle.setProgressCallback(undefined);
  }
  await inspectAndOfferApprovals(ctx, services, [scope]);
  if (
    ctx.hasUI &&
    (await ctx.ui.confirm(
      "Reload Pi resources?",
      "Reload extensions, skills, prompts, and themes now?",
    ))
  ) {
    await ctx.reload();
  } else {
    notify(ctx, "Use /reload to apply resource changes.", "info");
  }
}

async function listCommand(ctx: Ctx, services: CommandServices): Promise<void> {
  const packages = services.lifecycle.list();
  if (!packages.length) {
    notify(ctx, "No managed packages configured.", "info");
    return;
  }
  notify(
    ctx,
    packages
      .map(
        (pkg) =>
          `${pkg.source} [${pkg.scope}]${pkg.filtered ? " filtered" : ""}${pkg.installedPath ? `\n  ${pkg.installedPath}` : ""}`,
      )
      .join("\n"),
    "info",
  );
}

function compact(text: string | undefined, length = 88): string {
  if (!text) return "";
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > length
    ? `${normalized.slice(0, length - 1)}...`
    : normalized;
}

function fitColumn(text: string | undefined, width: number): string {
  const value = compact(text, width);
  return value.padEnd(width, " ");
}

interface SearchTableWidths {
  name: number;
  version: number;
  publisher: number;
}

function formatSearchTableCells(
  name: string,
  version: string,
  publisher: string,
  widths: SearchTableWidths,
): string {
  return [
    fitColumn(name, widths.name),
    fitColumn(version, widths.version),
    fitColumn(publisher, widths.publisher),
  ].join(" │ ");
}

function formatSearchTableRule(widths: SearchTableWidths): string {
  return [
    "─".repeat(widths.name),
    "─".repeat(widths.version),
    "─".repeat(widths.publisher),
  ].join("─┼─");
}

function formatSearchTableRow(
  pkg: import("./core").NpmPackageSummary,
  widths: SearchTableWidths,
): string {
  return formatSearchTableCells(
    pkg.name,
    pkg.version ?? "-",
    pkg.publisher ?? "-",
    widths,
  );
}

class SearchResultsTableSelect extends Container {
  readonly #selectList: SelectList;
  readonly #tui: TUI;

  constructor(
    title: string,
    widths: SearchTableWidths,
    items: SelectItem[],
    tui: TUI,
    theme: Theme,
    done: (value: string | undefined) => void,
  ) {
    super();
    this.#tui = tui;
    this.addChild(new Text(theme.fg("accent", theme.bold(title))));
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(
        theme.fg(
          "muted",
          `  ${formatSearchTableCells("Package", "Version", "Publisher", widths)}`,
        ),
      ),
    );
    this.addChild(
      new Text(theme.fg("dim", `  ${formatSearchTableRule(widths)}`)),
    );
    this.#selectList = new SelectList(
      items,
      Math.min(12, items.length),
      {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      },
      { maxPrimaryColumnWidth: 90 },
    );
    this.#selectList.onSelect = (item) => done(item.value);
    this.#selectList.onCancel = () => done(undefined);
    this.addChild(this.#selectList);
    this.addChild(new Spacer(1));
    this.addChild(new Text(theme.fg("dim", "enter select · esc cancel")));
  }

  handleInput(data: string): void {
    this.#selectList.handleInput(data);
    this.#tui.requestRender();
  }
}

function formatSearchDetails(
  pkg: import("./core").NpmPackageSummary,
  index?: number,
): string {
  const heading = `${index === undefined ? "" : `${index + 1}. `}${pkg.name}${pkg.version ? `@${pkg.version}` : ""}`;
  const lines = [heading];
  if (pkg.description) lines.push(`   ${compact(pkg.description, 140)}`);
  const evidence = [
    pkg.publisher ? `publisher: ${pkg.publisher}` : undefined,
    pkg.date ? `updated: ${pkg.date.slice(0, 10)}` : undefined,
    pkg.keywords?.length
      ? `keywords: ${pkg.keywords.slice(0, 5).join(", ")}`
      : undefined,
  ].filter(Boolean);
  if (evidence.length) lines.push(`   ${evidence.join(" | ")}`);
  if (pkg.repository) lines.push(`   repository: ${pkg.repository}`);
  lines.push(`   install: /extmgr install npm:${pkg.name}`);
  return lines.join("\n");
}

async function searchCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  let query = positional(args)
    .filter((part) => part !== "search")
    .join(" ");
  if (!query && ctx.hasUI)
    query =
      (await ctx.ui.input("Search npm Pi packages", "Name or keyword")) ?? "";
  if (!query) {
    notify(ctx, "Usage: /extmgr search <query>", "info");
    return;
  }
  const provider = new NpmDiscoveryProvider();
  try {
    const results = await provider.search(query, 50);
    if (!results.length) {
      notify(ctx, `No npm Pi packages found for ${query}.`, "info");
      return;
    }
    if (!ctx.hasUI) {
      notify(
        ctx,
        `npm registry results for "${query}" (HTTP search, not npm CLI):\n\n${results
          .slice(0, 20)
          .map((pkg, index) => formatSearchDetails(pkg, index))
          .join("\n\n")}`,
        "info",
      );
      return;
    }
    const visible = results.slice(0, 20);
    const widths = {
      name: Math.min(44, Math.max(...visible.map((pkg) => pkg.name.length), 7)),
      version: Math.min(
        12,
        Math.max(...visible.map((pkg) => (pkg.version ?? "-").length), 7),
      ),
      publisher: Math.min(
        24,
        Math.max(...visible.map((pkg) => (pkg.publisher ?? "-").length), 9),
      ),
    };
    const title = `npm Pi packages matching "${query}"`;
    const items = visible.map((pkg, index) => ({
      value: String(index),
      label: formatSearchTableRow(pkg, widths),
    }));
    let index = -1;
    if (ctx.mode === "tui") {
      const selected = await ctx.ui.custom<string | undefined>(
        (tui, theme, _keys, done) =>
          new SearchResultsTableSelect(title, widths, items, tui, theme, done),
      );
      index = selected === undefined ? -1 : Number.parseInt(selected, 10);
    } else {
      const selected = await ctx.ui.select(
        `${title} — package / version / publisher`,
        items.map((item) => item.label),
      );
      index = selected
        ? items.findIndex((item) => item.label === selected)
        : -1;
    }
    const pkg = index >= 0 ? visible[index] : undefined;
    if (!pkg) return;
    notify(ctx, formatSearchDetails(pkg), "info");
    const action = await ctx.ui.select(pkg.name, [
      "Review trust evidence and install",
      "Done",
    ]);
    if (action === "Review trust evidence and install") {
      await installCommand(ctx, services, ["install", `npm:${pkg.name}`]);
    }
  } catch (error) {
    notify(
      ctx,
      `Search failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

async function showCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const catalog = await services.lifecycle.resolveCatalog();
  const filter = positional(args).filter((part) => part !== "show")[0];
  const sections = [
    ["extensions", catalog.extensions],
    ["skills", catalog.skills],
    ["prompts", catalog.prompts],
    ["themes", catalog.themes],
  ] as const;
  const lines: string[] = [];
  for (const [type, resources] of sections) {
    const matching = filter
      ? resources.filter(
          (resource) =>
            resource.packageRoot?.includes(filter) ||
            resource.path.includes(filter),
        )
      : resources;
    if (!matching.length) continue;
    lines.push(`${type}:`);
    for (const resource of matching) {
      lines.push(
        `  ${resource.enabled ? "enabled" : "disabled"} ${resource.path}${resource.packageRoot ? `\n    package: ${resource.packageRoot}` : ""}`,
      );
    }
  }
  if (catalog.installFailures.length) {
    lines.push("install failures:");
    for (const failure of catalog.installFailures)
      lines.push(`  ${failure.source} [${failure.scope}]: ${failure.message}`);
  }
  notify(
    ctx,
    lines.length
      ? lines.join("\n")
      : filter
        ? `No resources match ${filter}.`
        : "No package resources resolved.",
    "info",
  );
}

async function removeCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const source = positional(args).filter((part) => part !== "remove")[0];
  if (!source) {
    notify(ctx, "Usage: /extmgr remove <source> [--project] [--yes]", "info");
    return;
  }
  const scope = scopeFrom(args);
  if (!args.includes("--yes")) {
    if (!ctx.hasUI) {
      notify(ctx, "Removal requires --yes in non-interactive mode.", "warning");
      return;
    }
    if (
      !(await ctx.ui.confirm(
        "Remove managed package?",
        `Remove ${source} from ${scope} scope?`,
      ))
    )
      return;
  }
  try {
    const removed = await services.lifecycle.remove(source, scope);
    await appendHistory(services.agentDir, {
      action: "remove",
      outcome: "success",
      source,
      scope,
    });
    notify(
      ctx,
      removed
        ? `Removed ${source}. Use /reload to apply.`
        : `${source} was not configured in ${scope} scope.`,
      "info",
    );
  } catch (error) {
    await appendHistory(services.agentDir, {
      action: "remove",
      outcome: "failure",
      source,
      scope,
      message: error instanceof Error ? error.message : String(error),
    });
    notify(
      ctx,
      `Remove failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

async function updateCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const source = positional(args).filter(
    (part) => part !== "update" && part !== "monitor",
  )[0];
  if (!(await ensureLegacyConsent(ctx, services, "user"))) return;
  if (!(await ensureLegacyConsent(ctx, services, "project"))) return;
  services.lifecycle.setProgressCallback((event) => {
    if (event.message)
      notify(ctx, event.message, event.type === "error" ? "error" : "info");
  });
  try {
    await services.lifecycle.update(source);
    await appendHistory(services.agentDir, {
      action: "update",
      outcome: "success",
      ...(source ? { source } : {}),
    });
    notify(
      ctx,
      source ? `Updated ${source}.` : "Managed packages updated.",
      "info",
    );
  } catch (error) {
    await appendHistory(services.agentDir, {
      action: "update",
      outcome: "failure",
      ...(source ? { source } : {}),
      message: error instanceof Error ? error.message : String(error),
    });
    notify(
      ctx,
      `Update failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    services.lifecycle.setProgressCallback(undefined);
    return;
  }
  services.lifecycle.setProgressCallback(undefined);
  await inspectAndOfferApprovals(ctx, services, ["user", "project"]);
}

async function approvalsCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const words = positional(args).filter((part) => part !== "approvals");
  const action = words[0];
  const inventory = await detectApprovalInventory({
    cwd: services.cwd,
    agentDir: services.agentDir,
    npmCommand: services.lifecycle.getNpmCommand(),
    scopes: args.includes("--project")
      ? ["project"]
      : args.includes("--global")
        ? ["user"]
        : ["user", "project"],
  });
  if (!inventory.capability.supported) {
    notify(
      ctx,
      inventory.capability.reason ??
        `Build approval unsupported for ${inventory.manager}.`,
      "warning",
    );
    return;
  }
  if (inventory.capability.mode === "advisory")
    notify(
      ctx,
      inventory.capability.reason ?? "npm approval is advisory/retroactive.",
      "warning",
    );
  for (const error of inventory.errors)
    notify(ctx, `Approval detection error: ${error}`, "warning");
  if (inventory.skillRequests.length) {
    notify(
      ctx,
      `pnpm agent-skill approval requests are pending but deferred in this release:\n${inventory.skillRequests.join("\n")}`,
      "warning",
    );
  }
  if (!inventory.pending.length) {
    notify(
      ctx,
      inventory.skillRequests.length
        ? "No pending build approvals; only deferred agent-skill requests were found."
        : "No pending build approvals.",
      "info",
    );
    return;
  }
  if (action === "approve" || action === "deny") {
    const name = words[1];
    const matches = inventory.pending.filter(
      (item) => item.packageName === name || item.id === name,
    );
    if (!name || matches.length !== 1) {
      notify(
        ctx,
        `Expected exactly one pending package match. Matches: ${matches.length}. Use /extmgr approvals to inspect.`,
        "warning",
      );
      return;
    }
    const breadth = args.includes("--name") ? "name" : "exact";
    try {
      const result = await decideBuildApproval({
        item: matches[0]!,
        decision: action,
        breadth,
        npmCommand: services.lifecycle.getNpmCommand(),
      });
      await appendHistory(services.agentDir, {
        action: "build-approval",
        outcome: "success",
        source: result.item.packageName,
        scope: result.item.scope,
        manager: result.item.manager,
        decision: result.decision,
        breadth: result.breadth ?? breadth,
      });
      notify(
        ctx,
        `${result.decision} ${result.item.packageName}.${result.warnings.length ? `\n${result.warnings.join("\n")}` : ""}`,
        result.warnings.length ? "warning" : "info",
      );
    } catch (error) {
      notify(
        ctx,
        `Approval command failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
    return;
  }
  notify(
    ctx,
    inventory.pending
      .map((item, index) => formatPending(item, index))
      .join("\n\n"),
    "warning",
  );
  if (ctx.hasUI) await decidePending(ctx, services, inventory.pending);
  else
    notify(
      ctx,
      "Use /extmgr approvals approve <package> [--name] or /extmgr approvals deny <package>.",
      "info",
    );
}

async function updateMonitorCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const action =
    positional(args).filter(
      (part) => !["update-monitor", "monitor"].includes(part),
    )[0] ?? "status";
  const scopes = { cwd: services.cwd, agentDir: services.agentDir };
  if (action === "enable" || action === "disable") {
    const settingScope = args.includes("--project") ? "project" : "global";
    writeUpdateMonitorEnabled(action === "enable", scopes, settingScope);
    await appendHistory(services.agentDir, {
      action: `update-monitor-${action}`,
      outcome: "success",
      metadata: { settingScope },
    });
    notify(
      ctx,
      `Update monitor ${action}d in ${settingScope} settings. It checks and notifies only.`,
      "info",
    );
    return;
  }
  if (action === "check") {
    const updates = await services.lifecycle.checkForAvailableUpdates();
    await writeUpdateMonitorState(services.agentDir, {
      lastCheckedAt: new Date().toISOString(),
      updates: updates.map((update) => ({ ...update })),
    });
    notify(
      ctx,
      updates.length
        ? `Updates available:\n${updates.map((update) => `${update.displayName} (${update.scope})`).join("\n")}`
        : "No managed package updates found.",
      "info",
    );
    return;
  }
  const prefs = readPreferences(scopes);
  const state = await readUpdateMonitorState(services.agentDir);
  notify(
    ctx,
    [
      `Update monitor: ${prefs.updateMonitorEnabled ? "enabled" : "disabled"} (daily, check-and-notify only)`,
      `Last checked: ${state.lastCheckedAt ?? "never"}`,
      `Known updates: ${state.updates?.length ?? 0}`,
    ].join("\n"),
    "info",
  );
}

async function evaluateLatestPiRelease(
  agentDir: string,
): Promise<PiSelfUpdateVerdict | undefined> {
  const release = await fetchLatestPiRelease();
  if (!release) return undefined;
  const state = await readPiSelfUpdateState(agentDir);
  await writePiSelfUpdateState(agentDir, {
    ...state,
    lastCheckedAt: new Date().toISOString(),
  });
  return evaluatePiRelease(release, VERSION);
}

function migrationNotice(verdict: PiSelfUpdateVerdict): string | undefined {
  if (verdict.kind !== "migration") return undefined;
  return `Pi ${verdict.version} is available under a new package name (${verdict.packageName}). Pi self-update never migrates packages — run "pi update" manually.`;
}

async function promptAndStartPiSelfUpdate(
  ctx: Pick<ExtensionCommandContext, "ui">,
  services: CommandServices,
  version: string,
): Promise<void> {
  const confirmed = await ctx.ui.confirm(
    `Pi ${version} is available`,
    `Update Pi now? The update runs in the background. This session keeps running ${VERSION}; new launches use the updated Pi.`,
  );
  await appendHistory(services.agentDir, {
    action: "self-update-consent",
    outcome: "info",
    metadata: { version, confirmed },
  });
  if (!confirmed) return;
  const started = await startPiSelfUpdate(services.agentDir, version);
  ctx.ui.notify(
    started
      ? `Pi is updating to ${version} in the background. New launches will use it; this session is unaffected.`
      : `Could not start the Pi updater. Run "pi update" manually; log: ${piSelfUpdateLogPath(services.agentDir)}`,
    started ? "info" : "warning",
  );
}

async function selfUpdateCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const action =
    positional(args).filter((part) => part !== "self-update")[0] ?? "status";
  const scopes = { cwd: services.cwd, agentDir: services.agentDir };
  if (action === "enable" || action === "disable") {
    const settingScope = args.includes("--project") ? "project" : "global";
    writePiSelfUpdateEnabled(action === "enable", scopes, settingScope);
    await appendHistory(services.agentDir, {
      action: `self-update-${action}d`,
      outcome: "success",
      metadata: { settingScope },
    });
    notify(
      ctx,
      action === "enable"
        ? `Pi self-update enabled in ${settingScope} settings. Interactive sessions check once per day and ask before updating.`
        : `Pi self-update disabled in ${settingScope} settings. You will not be asked or updated.`,
      "info",
    );
    return;
  }
  if (action === "check") {
    const verdict = await evaluateLatestPiRelease(services.agentDir);
    if (!verdict) {
      notify(
        ctx,
        "Could not check for a Pi release (offline or pi.dev unreachable).",
        "warning",
      );
      return;
    }
    const migration = migrationNotice(verdict);
    if (migration) {
      notify(ctx, migration, "warning");
      return;
    }
    if (verdict.kind === "up-to-date") {
      notify(ctx, `Pi is up to date (${VERSION}).`, "info");
      return;
    }
    const state = await readPiSelfUpdateState(services.agentDir);
    if (isPiUpdateInFlight(state, verdict.version, VERSION)) {
      notify(
        ctx,
        `An update to Pi ${verdict.version} is already running.`,
        "info",
      );
      return;
    }
    if (!ctx.hasUI) {
      notify(
        ctx,
        `Pi ${verdict.version} is available. Run "pi update" manually or use /extmgr self-update check in an interactive session.`,
        "info",
      );
      return;
    }
    await promptAndStartPiSelfUpdate(ctx, services, verdict.version);
    return;
  }
  const prefs = readPreferences(scopes);
  const state = await readPiSelfUpdateState(services.agentDir);
  notify(
    ctx,
    [
      `Pi self-update: ${prefs.piSelfUpdateEnabled ? "enabled" : "disabled"} (asks before updating, once per day at most)`,
      `Current version: ${VERSION}`,
      `Last checked: ${state.lastCheckedAt ?? "never"}`,
      `Update in flight: ${state.fired && isPiUpdateInFlight(state, state.fired.version, VERSION) ? state.fired.version : "none"}`,
    ].join("\n"),
    "info",
  );
}

async function piSelfUpdateStartup(
  ctx: Pick<ExtensionCommandContext, "ui" | "mode"> & { cwd: string },
  services: CommandServices,
): Promise<void> {
  if (ctx.mode !== "tui") return;
  let state = await readPiSelfUpdateState(services.agentDir);
  if (state.fired) {
    const fired = state.fired;
    const outcome = evaluateFiredOutcome(fired, VERSION);
    if (outcome !== "pending") {
      state = { ...state, fired: undefined };
      await writePiSelfUpdateState(services.agentDir, state);
      if (outcome === "applied") {
        await appendHistory(services.agentDir, {
          action: "self-update-applied",
          outcome: "success",
          metadata: { version: fired.version },
        });
      } else {
        await appendHistory(services.agentDir, {
          action: "self-update-failed",
          outcome: "failure",
          metadata: { version: fired.version },
        });
        ctx.ui.notify(
          `Pi self-update to ${fired.version} did not complete. Run "pi update" manually or wait for the next daily check. Log: ${piSelfUpdateLogPath(services.agentDir)}`,
          "warning",
        );
      }
    }
  }
  const preferences = readPreferences({
    cwd: ctx.cwd,
    agentDir: services.agentDir,
  });
  if (!preferences.piSelfUpdateEnabled) return;
  if (process.env["PI_OFFLINE"] || process.env["PI_SKIP_VERSION_CHECK"]) return;
  if (!shouldRunDailyCheck({ lastCheckedAt: state.lastCheckedAt })) return;
  const verdict = await evaluateLatestPiRelease(services.agentDir);
  if (!verdict) return;
  const migration = migrationNotice(verdict);
  if (migration) {
    ctx.ui.notify(migration, "warning");
    return;
  }
  if (verdict.kind !== "available") return;
  const fresh = await readPiSelfUpdateState(services.agentDir);
  if (isPiUpdateInFlight(fresh, verdict.version, VERSION)) return;
  await promptAndStartPiSelfUpdate(ctx, services, verdict.version);
}

async function historyCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const number = Number(
    positional(args).find((part) => /^\d+$/.test(part)) ?? "50",
  );
  const events = await readHistory(
    services.agentDir,
    Number.isFinite(number) ? number : 50,
  );
  notify(
    ctx,
    events.length
      ? events.map(formatHistoryEvent).join("\n")
      : "No extension manager history recorded.",
    "info",
  );
}

async function pathCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const source = positional(args).filter((part) => part !== "path")[0];
  if (!source) {
    notify(ctx, "Usage: /extmgr path <source> [--project]", "info");
    return;
  }
  const path = services.lifecycle.getInstalledPath(source, scopeFrom(args));
  notify(
    ctx,
    path ?? `No installed path found for ${source}.`,
    path ? "info" : "warning",
  );
}

async function verifyCommand(
  ctx: Ctx,
  services: CommandServices,
  args: string[],
): Promise<void> {
  const source = positional(args).filter((part) => part !== "verify")[0];
  if (!source) {
    notify(ctx, "Usage: /extmgr verify <source> [--project]", "info");
    return;
  }
  const scope = scopeFrom(args);
  const path = services.lifecycle.getInstalledPath(source, scope);
  if (!path || !existsSync(path)) {
    notify(ctx, `NOT INSTALLED ${source} [${scope}]`, "warning");
    return;
  }
  const catalog = await services.lifecycle.resolveCatalog();
  const resources = [
    ...catalog.extensions,
    ...catalog.skills,
    ...catalog.prompts,
    ...catalog.themes,
  ].filter((resource) => resource.packageRoot === path);
  const manifestExists = existsSync(join(path, "package.json"));
  notify(
    ctx,
    [
      `Path: ${path}`,
      `Manifest: ${manifestExists ? "present" : "missing"}`,
      `Resolved resources: ${resources.length}`,
      `Enabled resources: ${resources.filter((resource) => resource.enabled).length}`,
    ].join("\n"),
    manifestExists ? "info" : "warning",
  );
}

async function interactiveMenu(
  ctx: Ctx,
  services: CommandServices,
): Promise<void> {
  if (!ctx.hasUI) {
    notify(
      ctx,
      "The interactive extension manager requires Pi's UI.",
      "warning",
    );
    return;
  }
  const choice = await ctx.ui.select("Extension manager", [
    "List installed packages",
    "Search npm packages",
    "Install package",
    "Remove package",
    "Update packages",
    "Show package resources",
    "Review build approvals",
    "Check update monitor",
    "Pi self-update",
    "History",
  ]);
  if (choice === "List installed packages") return listCommand(ctx, services);
  if (choice === "Search npm packages") return searchCommand(ctx, services, []);
  if (choice === "Install package") {
    const source = await ctx.ui.input(
      "Install managed package",
      "npm:name, git:source, or local path",
    );
    if (!source) return;
    const scope = await ctx.ui.select("Install scope", ["user", "project"]);
    return installCommand(ctx, services, [
      "install",
      source,
      ...(scope === "project" ? ["--project"] : []),
    ]);
  }
  if (choice === "Remove package") {
    const packages = services.lifecycle.list();
    if (!packages.length) {
      notify(ctx, "No managed packages configured.", "info");
      return;
    }
    const labels = packages.map((pkg) => `${pkg.source} [${pkg.scope}]`);
    const selected = await ctx.ui.select("Remove managed package", labels);
    const index = selected ? labels.indexOf(selected) : -1;
    const pkg = index >= 0 ? packages[index] : undefined;
    if (!pkg) return;
    return removeCommand(ctx, services, [
      "remove",
      pkg.source,
      ...(pkg.scope === "project" ? ["--project"] : []),
    ]);
  }
  if (choice === "Update packages") {
    const packages = services.lifecycle.list();
    const labels = [
      "All managed packages",
      ...packages.map((pkg) => `${pkg.source} [${pkg.scope}]`),
    ];
    const selected = await ctx.ui.select("Update managed packages", labels);
    if (!selected) return;
    if (selected === "All managed packages")
      return updateCommand(ctx, services, ["update"]);
    const index = labels.indexOf(selected) - 1;
    const pkg = index >= 0 ? packages[index] : undefined;
    if (pkg) return updateCommand(ctx, services, ["update", pkg.source]);
    return;
  }
  if (choice === "Show package resources")
    return showCommand(ctx, services, []);
  if (choice === "Review build approvals")
    return approvalsCommand(ctx, services, []);
  if (choice === "Check update monitor")
    return updateMonitorCommand(ctx, services, ["check"]);
  if (choice === "Pi self-update")
    return selfUpdateCommand(ctx, services, ["status"]);
  if (choice === "History") return historyCommand(ctx, services, []);
}

export async function handleExtmgrCommand(
  argsText: string,
  ctx: Ctx,
  services: CommandServices,
): Promise<void> {
  const args = tokens(argsText);
  const command = args[0] ?? "";
  try {
    if (!command) return interactiveMenu(ctx, services);
    if (["list", "installed"].includes(command))
      return listCommand(ctx, services);
    if (command === "search" || command === "remote")
      return searchCommand(ctx, services, args);
    if (command === "show") return showCommand(ctx, services, args);
    if (command === "install") return installCommand(ctx, services, args);
    if (command === "remove") return removeCommand(ctx, services, args);
    if (command === "update" && args[1] !== "monitor")
      return updateCommand(ctx, services, args);
    if (command === "approvals") return approvalsCommand(ctx, services, args);
    if (command === "update-monitor" || command === "auto-update")
      return updateMonitorCommand(ctx, services, args);
    if (command === "self-update")
      return selfUpdateCommand(ctx, services, args);
    if (command === "history") return historyCommand(ctx, services, args);
    if (command === "path") return pathCommand(ctx, services, args);
    if (command === "verify") return verifyCommand(ctx, services, args);
    notify(ctx, `Unknown /extmgr command: ${command}`, "warning");
  } catch (error) {
    notify(
      ctx,
      `extmgr failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

export async function runStartupChecks(
  ctx: Pick<ExtensionCommandContext, "ui" | "mode"> & { cwd: string },
  services: CommandServices,
): Promise<void> {
  await piSelfUpdateStartup(ctx, services);
  const old = detectOldPlugin(services.agentDir);
  let configuredOldPackage: boolean;
  try {
    configuredOldPackage = services.lifecycle.list().some((pkg) => {
      const source = pkg.source.replace(/^npm:/, "");
      return (
        source === "pi-extension-manager" ||
        source.startsWith("pi-extension-manager@")
      );
    });
  } catch {
    configuredOldPackage = false;
  }
  if (old.packageInstalled || configuredOldPackage) {
    ctx.ui.notify(
      `Third-party pi-extension-manager is installed or configured${old.packageInstalled ? ` at ${old.packagePath}` : ""}. /extmgr is this workspace's successor. Guided migration import is deferred; do not run both managers on the same state without reviewing overlap.`,
      "warning",
    );
  } else if (old.cacheExists) {
    ctx.ui.notify(
      `Old extension-manager cache detected at ${old.cachePath}. Guided migration import is deferred.`,
      "info",
    );
  }
  const preferences = readPreferences({
    cwd: ctx.cwd,
    agentDir: services.agentDir,
  });
  if (!preferences.updateMonitorEnabled) return;
  const state = await readUpdateMonitorState(services.agentDir);
  if (!shouldRunDailyCheck(state)) return;
  const updates = await services.lifecycle
    .checkForAvailableUpdates()
    .catch(() => undefined);
  if (!updates) return;
  await writeUpdateMonitorState(services.agentDir, {
    lastCheckedAt: new Date().toISOString(),
    updates: updates.map((update) => ({ ...update })),
  });
  if (updates.length) {
    ctx.ui.notify(
      `Managed package updates available: ${updates.map((update) => update.displayName).join(", ")}. Run /extmgr update when ready.`,
      "info",
    );
  }
}
