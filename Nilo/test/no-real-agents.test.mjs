import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const GUARD = new URL("./support/no-real-agents.mjs", import.meta.url).href;
const FAKES = new URL("./support/fake-cli.mjs", import.meta.url).href;
const AGENTS = new URL("../src/agents/external-agents.mjs", import.meta.url).href;

/** Un fichero de prueba aparte, corrido con la barrera como lo hace la suite. */
async function suite(t, body) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-barrera-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "ajena.test.mjs");
  await writeFile(file, `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { runCli } from ${JSON.stringify(AGENTS)};\nimport { fakeClis } from ${JSON.stringify(FAKES)};\n${body}`, "utf8");
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--import", GUARD, "--test", file], { encoding: "utf8", env, windowsHide: true });
  return { code: result.status, text: `${result.stdout}${result.stderr}` };
}

// PB1 (1.7.4): las pruebas heredan el PATH de la máquina, y una que olvidaba poner su CLI falsa gastaba la cuenta real.
for (const name of ["claude", "codex"]) {
  test(`PB1: una prueba que arranca ${name} sin poner la suya falla y lo nombra, aunque no mire el resultado`, async (t) => {
    const { code, text } = await suite(t, `test("olvidadiza", async () => { const result = await runCli("${name}", ["--version"]); assert.equal(result.code, 97); });`);
    assert.notEqual(code, 0);
    assert.match(text, /NILO-TEST-REAL-AGENT: ajena\.test\.mjs arrancó/);
    assert.match(text, new RegExp(`${name} --version`));
  });
}

test("PB1: la CLI falsa de una prueba va delante de la barrera", async (t) => {
  const { code, text } = await suite(t, `import { mkdtemp } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
test("cuidadosa", async () => { const { env } = await fakeClis(await mkdtemp(join(tmpdir(), "nilo-falsa-")), ["claude"]); assert.match((await runCli("claude", ["--version"], { env })).stdout, /claude-fake/); });`);
  assert.equal(code, 0, text);
});

test("PB1: los comandos que corren la suite cargan la barrera", async () => {
  const { scripts } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const [name, line] of Object.entries(scripts)) for (const part of line.split("&&").filter((command) => / --test\b/.test(command))) {
    assert.match(part, /node --import \.\/test\/support\/no-real-agents\.mjs --test/, name);
  }
});
