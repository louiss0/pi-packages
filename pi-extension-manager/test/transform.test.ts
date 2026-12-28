import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeTransformation,
  kebabCaseName,
  piTopLevelResourceDirs,
  planTransformation,
  transformTypeFromFlags,
} from "../src/transform";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "extmgr-transform-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function writeInput(
  root: string,
  relative: string,
  content = "// ext",
): Promise<string> {
  const path = join(root, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  return path;
}

function planOptions(dir: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "extension" as const,
    input: "",
    cwd: dir,
    agentDir: join(dir, "agent"),
    ...overrides,
  };
}

describe("transformTypeFromFlags", () => {
  it("maps per-type flags to resource types", () => {
    expect(transformTypeFromFlags(["--extension-to-package"])).toBe(
      "extension",
    );
    expect(transformTypeFromFlags(["--skill-to-package"])).toBe("skill");
    expect(transformTypeFromFlags(["--prompt-to-package"])).toBe("prompt");
    expect(transformTypeFromFlags(["--project"])).toBeUndefined();
  });
});

describe("kebabCaseName", () => {
  it("normalizes names for packages", () => {
    expect(kebabCaseName("My Cool_Ext")).toBe("my-cool-ext");
    expect(kebabCaseName("foo")).toBe("foo");
    expect(kebabCaseName("---")).toBe("");
  });
});

describe("planTransformation", () => {
  it("plans a file transformation with cwd default target", async () => {
    const dir = await tempDir();
    await writeInput(dir, "foo.ts");
    const result = await planTransformation(
      planOptions(dir, { input: "foo.ts" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.resourceName).toBe("foo");
    expect(result.plan.targetDir).toBe(join(dir, "foo"));
    expect(result.plan.compose).toBe(false);
    expect(result.plan.moves).toEqual([
      {
        from: join(dir, "foo.ts"),
        to: join(dir, "foo", "extensions", "foo.ts"),
      },
    ]);
  });

  it("routes skills into skills/<name>/SKILL.md", async () => {
    const dir = await tempDir();
    await writeInput(dir, "bar.md", "# skill");
    const result = await planTransformation(
      planOptions(dir, { type: "skill", input: "bar.md" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.moves[0]?.to).toBe(
      join(dir, "bar", "skills", "bar", "SKILL.md"),
    );
  });

  it("routes prompts into prompts/<name>.md", async () => {
    const dir = await tempDir();
    await writeInput(dir, "baz.md", "# prompt");
    const result = await planTransformation(
      planOptions(dir, { type: "prompt", input: "baz.md" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.moves[0]?.to).toBe(
      join(dir, "baz", "prompts", "baz.md"),
    );
  });

  it("refuses type mismatches", async () => {
    const dir = await tempDir();
    await writeInput(dir, "foo.md", "# nope");
    const result = await planTransformation(
      planOptions(dir, { input: "foo.md" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain(".ts or .js");
  });

  it("refuses explicit targets inside Pi top-level resource directories", async () => {
    const dir = await tempDir();
    const agentDir = join(dir, "agent");
    await writeInput(agentDir, join("extensions", "foo.ts"));
    const result = await planTransformation(
      planOptions(dir, {
        input: join(agentDir, "extensions", "foo.ts"),
        target: join(agentDir, "extensions", "foo"),
        agentDir,
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("top-level resource directory");
  });

  it("defaults the target to the cwd even when input lives in a resource dir", async () => {
    const dir = await tempDir();
    const agentDir = join(dir, "agent");
    await writeInput(agentDir, join("extensions", "foo.ts"));
    const result = await planTransformation(
      planOptions(dir, {
        input: join(agentDir, "extensions", "foo.ts"),
        agentDir,
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.targetDir).toBe(join(dir, "foo"));
  });

  it("moves directory input files out into the fresh target", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "input"), { recursive: true });
    await writeInput(dir, join("input", "foo.ts"));
    const result = await planTransformation(
      planOptions(dir, { input: "input", target: "pkg" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.targetDir).toBe(join(dir, "pkg"));
    expect(result.plan.moves).toEqual([
      {
        from: join(dir, "input", "foo.ts"),
        to: join(dir, "pkg", "extensions", "foo.ts"),
      },
    ]);
    await executeTransformation(result.plan);
    expect(existsSync(join(dir, "pkg", "extensions", "foo.ts"))).toBe(true);
    expect(existsSync(join(dir, "input"))).toBe(false);
  });

  it("refuses targets strictly inside the input directory", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "input"), { recursive: true });
    await writeInput(dir, join("input", "foo.ts"));
    const result = await planTransformation(
      planOptions(dir, { input: "input", target: join("input", "nested") }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("inside the input directory");
  });

  it("refuses non-empty targets that are not valid packages", async () => {
    const dir = await tempDir();
    await writeInput(dir, "foo.ts");
    await writeInput(dir, join("target", "random.txt"), "junk");
    const result = await planTransformation(
      planOptions(dir, { input: "foo.ts", target: "target" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("non-empty");
  });

  it("composes into existing valid packages", async () => {
    const dir = await tempDir();
    await writeInput(dir, "bar.md", "# skill");
    await writeInput(
      dir,
      join("pkg", "package.json"),
      JSON.stringify({ name: "pkg", version: "0.1.0" }),
    );
    const result = await planTransformation(
      planOptions(dir, { type: "skill", input: "bar.md", target: "pkg" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.compose).toBe(true);
  });

  it("refuses resource-name collisions in existing packages", async () => {
    const dir = await tempDir();
    await writeInput(dir, "foo.ts");
    await writeInput(
      dir,
      join("pkg", "package.json"),
      JSON.stringify({ name: "pkg" }),
    );
    await writeInput(dir, join("pkg", "extensions", "foo.ts"), "// existing");
    const result = await planTransformation(
      planOptions(dir, { input: "foo.ts", target: "pkg" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("already exists");
  });

  it("derives skill names from the parent directory for SKILL.md input", async () => {
    const dir = await tempDir();
    await writeInput(dir, join("my-skill", "SKILL.md"), "# skill");
    const result = await planTransformation(
      planOptions(dir, { type: "skill", input: join("my-skill", "SKILL.md") }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.resourceName).toBe("my-skill");
  });
});

describe("executeTransformation", () => {
  it("scaffolds essentials and moves the file out of its original location", async () => {
    const dir = await tempDir();
    await writeInput(dir, "foo.ts");
    const result = await planTransformation(
      planOptions(dir, { input: "foo.ts" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await executeTransformation(result.plan);

    expect(existsSync(join(dir, "foo.ts"))).toBe(false);
    expect(existsSync(join(dir, "foo", "extensions", "foo.ts"))).toBe(true);
    expect(existsSync(join(dir, "foo", "README.md"))).toBe(true);
    expect(existsSync(join(dir, "foo", "LICENSE"))).toBe(true);

    const manifest = JSON.parse(
      await readFile(join(dir, "foo", "package.json"), "utf8"),
    );
    expect(manifest.name).toBe("foo");
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.keywords).toContain("pi-package");
    expect(manifest.pi.extensions).toEqual(["extensions"]);
    expect(manifest.files).toContain("extensions");
  });

  it("merges the pi manifest when composing into an existing package", async () => {
    const dir = await tempDir();
    await writeInput(dir, "bar.md", "# skill");
    await writeInput(
      dir,
      join("pkg", "package.json"),
      JSON.stringify({
        name: "pkg",
        files: ["extensions"],
        pi: { extensions: ["extensions"] },
      }),
    );
    const result = await planTransformation(
      planOptions(dir, { type: "skill", input: "bar.md", target: "pkg" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await executeTransformation(result.plan);

    const manifest = JSON.parse(
      await readFile(join(dir, "pkg", "package.json"), "utf8"),
    );
    expect(manifest.pi.skills).toEqual(["skills"]);
    expect(manifest.files).toContain("skills");
    expect(existsSync(join(dir, "pkg", "skills", "bar", "SKILL.md"))).toBe(
      true,
    );
  });

  it("does not scaffold dev tooling", async () => {
    const dir = await tempDir();
    await writeInput(dir, "foo.ts");
    const result = await planTransformation(
      planOptions(dir, { input: "foo.ts" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await executeTransformation(result.plan);
    expect(existsSync(join(dir, "foo", "vitest.config.ts"))).toBe(false);
    expect(existsSync(join(dir, "foo", "tsconfig.json"))).toBe(false);
    expect(existsSync(join(dir, "foo", "scripts"))).toBe(false);
  });
});

describe("piTopLevelResourceDirs", () => {
  it("covers extensions, skills, and prompts in agent and project dirs", () => {
    const dirs = piTopLevelResourceDirs("/agent", "/project");
    expect(dirs).toContain(resolve("/agent", "extensions"));
    expect(dirs).toContain(resolve("/agent", "skills"));
    expect(dirs).toContain(resolve("/agent", "prompts"));
    expect(dirs).toContain(resolve("/project", "extensions"));
  });
});
