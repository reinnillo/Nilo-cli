import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { harnessPaths } from "#core/paths";
import { areaDecision, harnessArea } from "#work/harness-areas";
import { RUNTIME_AREAS, looseRuntime, runtimeArea, unitFolder } from "#work/runtime-areas";
import { doctor } from "#validation/doctor";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";

/** RT1 (1.8.0): cada cosa de `.Nilo/runtime/` está declarada, cada unit tiene su carpeta y lo suelto se dice. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-areas-${process.pid}`);

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-areas-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  return proyecto(parent, "areas");
}

test("todo sitio de runtime/ que nombra el código está en la tabla", async () => {
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  const files = (await readdir(source, { recursive: true })).filter((name) => name.endsWith(".mjs"));
  const seen = new Map();
  for (const file of files) {
    // Lo que una actualización quita no se declara: no queda.
    if (file.endsWith("retired-paths.mjs")) continue;
    const text = await readFile(join(source, file), "utf8");
    const forms = [/\.runtime,\s*"([^"]+)"/g, /(?:harness|"\.Nilo"),\s*"runtime",\s*"([^"]+)"/g, /\.Nilo\/runtime\/([\w.-]*\w)(?=[/`"'\s)*])/g, /\$\{RUNTIME\}\/([\w-]+)/g, /\bcollection: "([^"]+)"/g];
    for (const form of forms) for (const [, name] of text.matchAll(form)) seen.set(name, file);
  }
  assert.ok(seen.size > 30, "la búsqueda dejó de encontrar los sitios");
  assert.deepEqual([...seen].filter(([name]) => !runtimeArea(name)), []);
  for (const [name, { type, label }] of Object.entries(RUNTIME_AREAS)) assert.ok(["live", "record", "evidence", "archive", "derived"].includes(type) && label, name);
});

test("un proyecto recién instalado y otro con un ciclo entero no tienen nada suelto", async (t) => {
  const root = await project(t);
  assert.deepEqual(await looseRuntime(root), []);
  await entregar(root);
  await auditar(root);
  assert.deepEqual(await looseRuntime(root), []);
  assert.ok(!(await doctor(root)).checks.some((check) => check.id === "loose-files"));
});

test("doctor enseña lo suelto, lo que ocupa y dónde va, y no lo toca", async (t) => {
  const root = await project(t);
  const { runtime } = harnessPaths(root);
  await writeFile(join(runtime, "u007-captura.png"), Buffer.alloc(300_000));
  await mkdir(join(runtime, "tmp-aud3"), { recursive: true });
  await writeFile(join(runtime, "tmp-aud3", "x-response.json"), "{}");
  await writeFile(join(runtime, "deploy.json.1234.tmp"), "{}");
  await mkdir(join(runtime, "legacy-16"), { recursive: true });
  const check = (await doctor(root)).checks.find((entry) => entry.id === "loose-files");
  assert.equal(check.status, "WARN");
  assert.match(check.detail, /2 cosas que no son de Nilo.*u007-captura\.png, 0\.3 MB; tmp-aud3, 1 KB.*evidence\/UNIT\//s);
  assert.equal((await looseRuntime(root)).length, 2);
});

test("quien trabaja una unit puede escribir en su carpeta y no suelto en runtime/", () => {
  const folder = unitFolder(UNIT);
  assert.equal(unitFolder("tienda/U-003"), ".Nilo/runtime/evidence/tienda--U-003/");
  // Que cada brief la lleva lo comprueba briefs.test.mjs.
  const decide = (path) => areaDecision(harnessArea(path), path).decision;
  assert.equal(decide(`${folder}captura.png`), "allow");
  for (const path of [".Nilo/runtime/captura.png", ".Nilo/runtime/tmp-aud3/a.json", ".Nilo/runtime/deploy.json", ".Nilo/runtime/claims/x.json"]) assert.equal(decide(path), "deny", path);
  assert.match(areaDecision(harnessArea(".Nilo/runtime/captura.png"), ".Nilo/runtime/captura.png").reason, /evidence\/UNIT\//);
});
