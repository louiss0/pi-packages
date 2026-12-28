const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { dirname, resolve } = require("node:path");
const { test } = require("node:test");

const { readJson } = require("@nx/devkit");
const { createTreeWithEmptyWorkspace } = require("@nx/devkit/testing");
const { createPiPackageGenerator } = require("./shared.cjs");

for (const kind of ["package", "extension"]) {
  test(`${kind} scaffolds targets compatible with Nx 24`, async () => {
    const tree = createTreeWithEmptyWorkspace();
    const name = `pi-smoke-${kind}`;
    tree.write("pnpm-workspace.yaml", 'packages:\n  - "tools/pi-generators"\n');
    tree.write("tsconfig.json", '{"references":[]}');

    await createPiPackageGenerator(tree, { name }, kind);

    const project = readJson(tree, `${name}/project.json`);
    const manifest = readJson(tree, `${name}/package.json`);
    assert.equal(project.targets.lint?.executor, undefined);
    assert.equal(project.targets.lint?.command, undefined);
    assert.equal(project.targets.test.executor, "nx:run-commands");
    assert.equal(
      project.targets.typecheck.options.command,
      "pnpm --workspace-root exec tsc -p {projectRoot}/tsconfig.json --noEmit",
    );
    assert.equal(manifest.scripts, undefined);
    assert.ok(tree.exists(`${name}/extensions`));
    assert.ok(tree.exists(`${name}/eslint.config.mjs`));
    assert.ok(
      readJson(tree, "tsconfig.json").references.some(
        (ref) => ref.path === `./${name}`,
      ),
    );
    if (kind === "extension") {
      assert.ok(manifest.keywords.includes("pi-package"));
    }
  });
}

for (const [target, file] of [
  ["check", "biome.json"],
  ["metadata", "tools/validate-package-metadata.mjs"],
]) {
  test(`${file} affects every ${target} task without legacy mode`, () => {
    const nxPackagePath = require.resolve("nx/package.json");
    const nxCli = resolve(
      dirname(nxPackagePath),
      require(nxPackagePath).bin.nx,
    );
    const env = { ...process.env, NX_DAEMON: "false" };
    delete env.NX_BASE;
    delete env.NX_HEAD;
    const result = spawnSync(
      process.execPath,
      [nxCli, "affected", "-t", target, `--files=${file}`, "--explain=stdout"],
      {
        cwd: resolve(__dirname, "../../../.."),
        encoding: "utf8",
        env,
        timeout: 120000,
      },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const explanation = JSON.parse(result.stdout);
    assert.ok(explanation.requested.total > 0);
    assert.equal(explanation.touched.length, explanation.requested.total);
    assert.ok(explanation.touched.every((task) => task.endsWith(`:${target}`)));
  });
}
