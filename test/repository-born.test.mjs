import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { scmFor } from "#core/scm";
import { createBaseSnapshot } from "#core/snapshot";
import { acceptBlock } from "#execution/block-audit";
import { readCodeRun, startCodeRun } from "#execution/code-run";
import { blockOf } from "#work/blocks";
import { claimWorkItem } from "#work/claims";
import { reservedChanges } from "#work/reservations";
import { UNIT, ejecutar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { planningSession } from "./support/planning.mjs";

/** RN1 (1.8.2): un repositorio que aparece durante una tarea se mide, se monta y se compara entero. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-born-${process.pid}`);

const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
function iniciar(root) {
  git(root, "init", "-q");
  for (const [key, value] of [["user.email", "nilo@example.invalid"], ["user.name", "Nilo"], ["core.autocrlf", "false"], ["core.quotePath", "true"]]) git(root, "config", key, value);
}
const guardar = (root, message = "todo") => { git(root, "add", "-A"); git(root, "commit", "-q", "-m", message); };

async function escribir(root, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) { await rm(join(root, path)); continue; }
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

const ANTES = { "app/igual.js": "igual\n", "app/cambia.js": "antes\n", "app/borrado.js": "se irá\n", "app/hondo/canción.js": "antes\n" };
const DESPUES = { "app/cambia.js": "después\n", "app/borrado.js": null, "app/hondo/canción.js": "después\n", "app/nuevo.js": "nuevo\n" };
const ESPERADO = ["app/borrado.js", "app/cambia.js", "app/hondo/canción.js", "app/nuevo.js"];

/** Una raíz con `app/` dentro, y la revisión con la que se abre la tarea. */
async function abierta(t, provider, files = ANTES) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `nilo-born-${provider}-`)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await escribir(root, { ".Nilo/config.json": `${JSON.stringify({ scm: { provider } })}\n`, ".gitignore": "/.Nilo/\n", "raiz.txt": "raíz\n", ...files });
  if (provider === "git") { iniciar(root); guardar(root, "base"); } else await createBaseSnapshot(root);
  return { root, base: await scmFor(root).headId() };
}

/** Cómo aparece el repositorio en `app/`, con lo de la tarea ya escrito. */
const VARIANTES = {
  "sin historia": async (root) => { await escribir(root, DESPUES); iniciar(join(root, "app")); },
  "con todo añadido": async (root) => { await escribir(root, DESPUES); iniciar(join(root, "app")); git(join(root, "app"), "add", "-A"); },
  "con commit previo": async (root) => { iniciar(join(root, "app")); guardar(join(root, "app"), "como estaba"); await escribir(root, DESPUES); },
  "con todo guardado": async (root) => { await escribir(root, DESPUES); iniciar(join(root, "app")); guardar(join(root, "app")); },
};

const listar = async (directory) => (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1).replaceAll("\\", "/")).filter((path) => !/(^|\/)\.git(\/|$)/.test(path)).sort();
const contenido = async (directory) => Object.fromEntries(await Promise.all((await listar(directory)).map(async (path) => [path, await readFile(join(directory, path), "utf8")])));

for (const provider of ["git", "none"]) {
  for (const [variante, aparece] of Object.entries(VARIANTES)) {
    test(`raíz ${provider}, repositorio ${variante}: mide y monta lo mismo que hay en la carpeta`, async (t) => {
      const { root, base } = await abierta(t, provider);
      await aparece(root);
      const scm = scmFor(root);
      const reservation = { patterns: ["app/**"] };
      const changes = await reservedChanges(root, reservation, base);
      assert.deepEqual(changes.paths, ESPERADO);
      assert.equal(changes.without_before, undefined, "la raíz guardaba lo que había");
      // El antes de cada uno: su contenido, o que no existía.
      assert.equal(scm.contentId(base, "app/nuevo.js"), null);
      assert.notEqual(scm.contentId(base, "app/borrado.js"), null);
      if (provider === "git") assert.equal(scm.blobAt(base, "app/cambia.js").toString(), "antes\n");
      assert.deepEqual((await scm.diffStat(base, changes.paths)).split("\n").map((line) => line.trim()).filter((line) => line.includes("|")).sort(),
        ["borrado.js | borrado", "cambia.js | cambiado", "hondo/canción.js | cambiado", "nuevo.js | nuevo"]);

      const directory = join(root, "..", `${root.split(/[\\/]/).at(-1)}-montado`);
      t.after(() => rm(directory, { recursive: true, force: true }));
      // Lo que se monta para juzgar: HEAD con lo de la tarea encima.
      await scm.materialize("HEAD", directory, { skip: (path) => changes.paths.includes(path) });
      for (const path of changes.paths) {
        if (existsSync(join(root, path))) await escribir(directory, { [path]: await readFile(join(root, path)) }); else await rm(join(directory, path), { force: true });
      }
      assert.deepEqual(await contenido(join(directory, "app")), await contenido(join(root, "app")));
      await scm.dematerialize(directory);
      assert.equal(existsSync(directory), false);
      // Y la base, como estaba.
      if (provider === "git") {
        await scm.materialize(base, directory);
        assert.deepEqual(await contenido(join(directory, "app")), Object.fromEntries(Object.entries(ANTES).map(([path, text]) => [path.slice(4), text]).sort(([left], [right]) => (left < right ? -1 : 1))));
        await scm.dematerialize(directory);
      }
    });
  }

  test(`raíz ${provider}: con un repositorio sin historia, lo sucio es lo que cambió respecto a lo que guardaba la raíz`, async (t) => {
    const { root } = await abierta(t, provider);
    await VARIANTES["con todo añadido"](root);
    assert.deepEqual((await scmFor(root).workingTreePaths()).filter((path) => path.startsWith("app/")).sort(), ESPERADO);
  });

  test(`raíz ${provider}: un repositorio traído de fuera se mide desde su historia, y se dice que no hay un antes`, async (t) => {
    const { root, base } = await abierta(t, provider, {});
    await escribir(root, ANTES);
    iniciar(join(root, "app")); guardar(join(root, "app"), "su historia");
    await escribir(root, DESPUES);
    const changes = await reservedChanges(root, { patterns: ["app/**"] }, base);
    assert.deepEqual(changes.paths, ESPERADO, "lo que ya traía guardado no lo escribió la tarea");
    assert.deepEqual(changes.without_before, ["app"]);
    assert.deepEqual((await reservedChanges(root, { patterns: ["otra/**"] }, base)).without_before, undefined, "sólo se dice de lo suyo");
    // Sin historia propia, todo lo que hay es nuevo, también lo añadido al índice.
    await rm(join(root, "app", ".git"), { recursive: true, force: true, maxRetries: 5 });
    iniciar(join(root, "app")); git(join(root, "app"), "add", "-A");
    assert.deepEqual((await reservedChanges(root, { patterns: ["app/**"] }, base)).paths, ["app/cambia.js", "app/hondo/canción.js", "app/igual.js", "app/nuevo.js"]);
  });
}

/** Una unit que crea un repositorio en `src/servicio/`, entregada, con la aceptación que falla en el candidato y en la base. */
async function entregada(t, before) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-born-ciclo-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, "ciclo");
  if (before) { await escribir(root, { "src/servicio/index.mjs": "export const valor = 0;\n" }); gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-m", "servicio"]); }
  await startCodeRun({ project: root, workItemId: UNIT });
  await claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  await escribir(root, { "src/servicio/index.mjs": "export const valor = roto;\n" });
  iniciar(join(root, "src", "servicio")); guardar(join(root, "src", "servicio"));
  await ejecutar(root, `nilo code:run:develop --id ${UNIT}`);
  const vistos = [];
  const runCommand = async ({ tree, label }) => {
    if (label.startsWith("validation:")) return { exit_code: 0 };
    vistos.push(existsSync(join(tree, "src", "servicio", "index.mjs")) ? await readFile(join(tree, "src", "servicio", "index.mjs"), "utf8") : null);
    return { exit_code: 1, stdout: "", stderr: "la prueba falla" };
  };
  const result = await acceptBlock({ project: root, block: (await blockOf(root, UNIT)).ref, sessionId: await planningSession(root), runCommand });
  return { result, vistos, round: (await readCodeRun(root, UNIT)).rounds[0] };
}

test("sin un antes con el que comparar, una prueba que falla reprueba y dice por qué", async (t) => {
  const { result, vistos, round } = await entregada(t, false);
  assert.equal(result.verdict, "FAIL");
  assert.equal(round.audit.acceptance_comparison.status, "UNAVAILABLE");
  assert.match(round.audit.acceptance_comparison.reason, /src\/servicio/);
  assert.ok(!vistos.includes(null), "no se corre sobre una base sin los ficheros");
  assert.deepEqual(round.developer.diff.without_before, ["src/servicio"]);
});

test("con un antes, un fallo que ya existía sigue sin contar", async (t) => {
  const { result, vistos, round } = await entregada(t, true);
  assert.equal(round.audit.acceptance_comparison.status, "PREEXISTENTE");
  assert.equal(result.verdict, "PASS");
  assert.equal(vistos.at(-1).replaceAll("\r\n", "\n"), "export const valor = 0;\n", "la base es lo que guardaba la raíz, como la saca git");
  assert.ok(round.developer.diff.changed_paths.includes("src/servicio/index.mjs"));
});
