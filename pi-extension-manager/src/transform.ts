import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

export type TransformResourceType = "extension" | "skill" | "prompt";

export interface TransformPlan {
  type: TransformResourceType;
  resourceName: string;
  inputPath: string;
  targetDir: string;
  compose: boolean;
  moves: { from: string; to: string }[];
}

export type TransformPlanResult =
  | { ok: true; plan: TransformPlan }
  | { ok: false; reason: string };

const TYPE_FLAGS: Record<string, TransformResourceType> = {
  "--extension-to-package": "extension",
  "--skill-to-package": "skill",
  "--prompt-to-package": "prompt",
};

export function transformTypeFromFlags(
  tokens: string[],
): TransformResourceType | undefined {
  for (const token of tokens) {
    const type = TYPE_FLAGS[token];
    if (type) return type;
  }
  return undefined;
}

export function kebabCaseName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

function resourceSubdir(
  type: TransformResourceType,
  resourceName: string,
): string {
  if (type === "extension") return "extensions";
  if (type === "prompt") return "prompts";
  return join("skills", resourceName);
}

function matchesType(file: string, type: TransformResourceType): boolean {
  const ext = extname(file).toLowerCase();
  if (type === "extension") return ext === ".ts" || ext === ".js";
  return ext === ".md";
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      out.push(...(await listFilesRecursive(path)));
    } else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Top-level resource directories Pi loads standalone resources from. */
export function piTopLevelResourceDirs(
  agentDir: string,
  projectDir?: string,
): string[] {
  const dirs: string[] = [];
  for (const base of [agentDir, ...(projectDir ? [projectDir] : [])]) {
    for (const kind of ["extensions", "skills", "prompts"])
      dirs.push(resolve(join(base, kind)));
  }
  return dirs;
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function readPackageName(dir: string): Promise<{
  name?: string | undefined;
  raw?: Record<string, unknown> | undefined;
}> {
  const path = join(dir, "package.json");
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >;
    const name = raw["name"];
    return { name: typeof name === "string" ? name : undefined, raw };
  } catch {
    return {};
  }
}

export async function planTransformation(options: {
  type: TransformResourceType;
  input: string;
  target?: string | undefined;
  cwd: string;
  agentDir: string;
}): Promise<TransformPlanResult> {
  const { type, cwd } = options;
  const inputPath = resolve(cwd, options.input);
  if (!existsSync(inputPath))
    return { ok: false, reason: `Input does not exist: ${inputPath}` };

  const inputStat = await stat(inputPath);
  const inputIsDir = inputStat.isDirectory();

  if (inputIsDir && type !== "extension" && type !== "skill")
    return {
      ok: false,
      reason:
        "Prompt transformation accepts a single .md file, not a directory.",
    };

  let resourceName: string;
  let files: string[];
  if (inputIsDir) {
    if (type === "skill") {
      const all = await listFilesRecursive(inputPath);
      files = all.filter((file) => extname(file).toLowerCase() === ".md");
      if (!files.some((file) => basename(file) === "SKILL.md"))
        return {
          ok: false,
          reason: `Skill directory must contain a SKILL.md: ${inputPath}`,
        };
    } else {
      const all = await listFilesRecursive(inputPath);
      files = all.filter((file) => matchesType(file, type));
    }
    if (files.length === 0)
      return {
        ok: false,
        reason: `No ${type} files found in ${inputPath}.`,
      };
    resourceName = kebabCaseName(basename(inputPath));
  } else {
    if (!matchesType(inputPath, type))
      return {
        ok: false,
        reason: `--${type}-to-package expects ${
          type === "extension" ? "a .ts or .js file" : "a .md file"
        }: ${inputPath}`,
      };
    if (type === "skill" && basename(inputPath) === "SKILL.md")
      resourceName = kebabCaseName(basename(dirname(inputPath)));
    else resourceName = kebabCaseName(basename(inputPath, extname(inputPath)));
    files = [inputPath];
  }

  if (!resourceName)
    return {
      ok: false,
      reason: `Cannot derive a package name from ${basename(inputPath)}.`,
    };

  const targetDir = options.target
    ? resolve(cwd, options.target)
    : resolve(cwd, resourceName);

  for (const dir of piTopLevelResourceDirs(
    resolve(options.agentDir),
    resolve(cwd),
  )) {
    if (isInside(targetDir, dir))
      return {
        ok: false,
        reason:
          `Refusing to scaffold a package inside Pi's top-level resource directory ${dir}. ` +
          "Pi would load it as standalone resources. Choose a target outside it.",
      };
  }

  const targetIsInput = inputIsDir && resolve(targetDir) === resolve(inputPath);
  if (inputIsDir && !targetIsInput && isInside(targetDir, inputPath))
    return {
      ok: false,
      reason: "Target directory is inside the input directory.",
    };

  const targetExists = existsSync(targetDir);
  let compose = false;
  if (targetExists) {
    const entries = await readdir(targetDir);
    const nonHidden = entries.filter((entry) => !entry.startsWith("."));
    if (nonHidden.length > 0 && !targetIsInput) {
      const { name, raw } = await readPackageName(targetDir);
      const validPackage = Boolean(raw && name);
      const inputFileAlone =
        !inputIsDir &&
        resolve(dirname(inputPath)) === resolve(targetDir) &&
        nonHidden.length === 1 &&
        nonHidden[0] === basename(inputPath);
      if (!validPackage && !inputFileAlone)
        return {
          ok: false,
          reason: `Target ${targetDir} is non-empty and not a valid package.`,
        };
      if (validPackage) compose = true;
    }
  }

  const subdir = resourceSubdir(type, resourceName);
  const moves: { from: string; to: string }[] = [];
  for (const file of files) {
    let destination: string;
    if (inputIsDir) {
      const relative = file.slice(inputPath.length + 1);
      destination = join(targetDir, subdir, relative);
    } else if (type === "skill") {
      destination = join(targetDir, subdir, "SKILL.md");
    } else {
      destination = join(targetDir, subdir, basename(file));
    }
    if (resolve(file) === resolve(destination)) continue;
    if (existsSync(destination))
      return {
        ok: false,
        reason: `Resource already exists in target: ${destination}`,
      };
    moves.push({ from: file, to: destination });
  }

  if (compose && moves.length === 0)
    return {
      ok: false,
      reason: "Nothing to move — the resource is already in place.",
    };

  return {
    ok: true,
    plan: { type, resourceName, inputPath, targetDir, compose, moves },
  };
}

function mitLicenseText(author: string): string {
  return `MIT License

Copyright (c) ${new Date().getFullYear()} ${author}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}

function scaffoldPackageJson(
  name: string,
  types: TransformResourceType[],
): string {
  const pi: Record<string, string[]> = {};
  const files: string[] = [];
  for (const type of types) {
    if (type === "extension") {
      pi["extensions"] = ["extensions"];
      files.push("extensions");
    } else if (type === "prompt") {
      pi["prompts"] = ["prompts"];
      files.push("prompts");
    } else {
      pi["skills"] = ["skills"];
      files.push("skills");
    }
  }
  const manifest: Record<string, unknown> = {
    name,
    version: "0.1.0",
    description: "",
    type: "module",
    license: "MIT",
    keywords: ["pi-package"],
    files,
    pi,
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function scaffoldReadme(name: string): string {
  return `# ${name}\n\nA Pi package.\n`;
}

async function moveFile(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await copyFile(from, to);
    await unlink(from);
  }
}

async function mergeManifestForType(
  targetDir: string,
  type: TransformResourceType,
): Promise<void> {
  const path = join(targetDir, "package.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch {
    return;
  }
  const dir =
    type === "extension"
      ? "extensions"
      : type === "prompt"
        ? "prompts"
        : "skills";
  let changed = false;
  if (raw["pi"] && typeof raw["pi"] === "object") {
    const pi = raw["pi"] as Record<string, unknown>;
    const key =
      type === "extension"
        ? "extensions"
        : type === "prompt"
          ? "prompts"
          : "skills";
    if (!(key in pi)) {
      pi[key] = [dir];
      changed = true;
    }
  }
  if (Array.isArray(raw["files"]) && !raw["files"].includes(dir)) {
    (raw["files"] as unknown[]).push(dir);
    changed = true;
  }
  if (changed) await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`);
}

export async function executeTransformation(
  plan: TransformPlan,
  options?: { author?: string },
): Promise<{ created: string[]; moved: string[] }> {
  const created: string[] = [];
  const moved: string[] = [];

  if (!plan.compose) {
    await mkdir(plan.targetDir, { recursive: true });
    const types: TransformResourceType[] = [plan.type];
    const packageJsonPath = join(plan.targetDir, "package.json");
    if (!existsSync(packageJsonPath)) {
      await writeFile(
        packageJsonPath,
        scaffoldPackageJson(plan.resourceName, types),
      );
      created.push(packageJsonPath);
    }
    const readmePath = join(plan.targetDir, "README.md");
    if (!existsSync(readmePath)) {
      await writeFile(readmePath, scaffoldReadme(plan.resourceName));
      created.push(readmePath);
    }
    const licensePath = join(plan.targetDir, "LICENSE");
    if (!existsSync(licensePath)) {
      await writeFile(
        licensePath,
        mitLicenseText(options?.author ?? "the package author"),
      );
      created.push(licensePath);
    }
  } else {
    await mergeManifestForType(plan.targetDir, plan.type);
  }

  const emptiedDirs = new Set<string>();
  for (const move of plan.moves) {
    await moveFile(move.from, move.to);
    moved.push(`${move.from} -> ${move.to}`);
    emptiedDirs.add(dirname(move.from));
  }

  if (plan.moves.length > 0) {
    const inputIsTarget = resolve(plan.inputPath) !== resolve(plan.targetDir);
    if (inputIsTarget && existsSync(plan.inputPath)) {
      const inputStat = await stat(plan.inputPath).catch(() => undefined);
      if (inputStat?.isDirectory()) {
        const remaining = await readdir(plan.inputPath).catch(() => ["x"]);
        if (remaining.length === 0)
          await rm(plan.inputPath, { recursive: true });
      }
    }
  }

  return { created, moved };
}
