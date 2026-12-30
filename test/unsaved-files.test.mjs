import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptBlock } from "#execution/block-audit";
import { mountBlockTree } from "#execution/block-tree";
import { readCodeRun, startCodeRun } from "#execution/code-run";
import { unsavedNotice } from "#execution/unsaved-files";
import { scmFor } from "#core/scm";
import { commitSnapshot } from "#core/snapshot";
import { blockOf } from "#work/blocks";
import { blockAuditState } from "#work/block-state";
import { claimWorkItem, listClaims } from "#work/claims";
import { CODE_UNIT, UNIT, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, planningSession, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * JU1 (1.8.4): una tarea no se aprueba si sus pruebas no llegaron a correr. La copia donde se juzga no lleva lo que el
 * proyecto tiene sin guardar y no es de ninguna tarea; si la prueba lo necesita, ni se aprueba por «fallo antiguo» ni se
 * culpa a quien entregó: se dice qué falta.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-unsaved-${process.pid}`);

async function caso(t, { command = null, antes = null } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-unsaved-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "copia");
  if (command) await updateAuthorizedUnit({ project: root, id: UNIT, reason: "La aceptación de este caso", spec: { code_unit: { ...CODE_UNIT, acceptance: { ...CODE_UNIT.acceptance, test_command: command } } } });
  if (antes) await antes(root);
  await entregar(root);
  const block = (await blockOf(root, UNIT)).ref;
  const sessionId = await planningSession(root);
  return { root, block, sessionId, juzgar: (runCommand) => acceptBlock({ project: root, block, sessionId, runCommand }), run: () => readCodeRun(root, UNIT) };
}
const escribe = async (root, path, text) => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
/** Pasa sólo si en su copia está `path` con `text` dentro; el resto de comandos, en verde. */
const necesita = (path, text = "", { vistos = [] } = {}) => async ({ tree, label }) => {
  if (label.startsWith("validation:")) return { exit_code: 0, stdout: "", stderr: "" };
  const bien = existsSync(join(tree, path)) && (await readFile(join(tree, path), "utf8")).includes(text);
  vistos.push([label, bien]);
  return { exit_code: bien ? 0 : 254, stdout: "", stderr: bien ? "" : `no existe ${path}` };
};

test("JU1: si la prueba necesita un fichero sin guardar, el bloque espera y lo nombra; guardado, se juzga y pasa", async (t) => {
  const data = await caso(t);
  await escribe(data.root, "servicio/package.json", '{"name":"servicio"}\n');
  const vistos = [];
  const result = await data.juzgar(necesita("servicio/package.json", "servicio", { vistos }));
  assert.deepEqual([result.verdict, result.blocked_by, result.unsaved], ["BLOCKED", "unsaved", ["servicio/package.json"]]);
  assert.deepEqual(vistos, [["acceptance", false], ["acceptance:unsaved", true]], "una ejecución más, y ninguna otra");
  const run = await data.run();
  assert.deepEqual([run.state, run.round, run.rounds[0].audit ?? null], ["AUDITING", 1, null], "ni se aprueba ni gasta ronda");
  assert.deepEqual(await listClaims(data.root), [], "nadie se queda con el bloque");
  assert.equal(existsSync(join(data.root, "servicio", "package.json")), true, "el proyecto no se toca");

  const { next } = await nextAction({ project: data.root, sessionId: data.sessionId });
  assert.equal(next.command, `nilo code:block:show --block ${data.block}`);
  assert.match(next.why, /La orden: git add -- servicio\/package\.json && git commit -m TEXT/);
  assert.equal(next.cause.code, "unsaved-files");
  await assert.rejects(data.juzgar(necesita("servicio/package.json")), /BLOCK-AWAITS-SAVE: .*servicio\/package\.json/);
  gitIn(data.root, ["add", "--", "servicio/package.json"]); gitIn(data.root, ["commit", "-qm", "el servicio"]);
  assert.equal((await blockAuditState(data.root, data.block)).ready, "audit", "sin él pendiente, se puede juzgar");
  assert.equal((await data.juzgar(necesita("servicio/package.json"))).verdict, "PASS");
});

test("JU1: con la ejecución de verdad, un guion sin guardar que la prueba llama ni la aprueba ni la reprueba", async (t) => {
  const data = await caso(t, { command: "node comprobar.mjs" });
  await escribe(data.root, "comprobar.mjs", "process.exit(0);\n");
  const result = await data.juzgar(undefined);
  assert.deepEqual([result.verdict, result.blocked_by, result.unsaved], ["BLOCKED", "unsaved", ["comprobar.mjs"]]);
  gitIn(data.root, ["add", "comprobar.mjs"]); gitIn(data.root, ["commit", "-qm", "el guion"]);
  assert.equal((await data.juzgar(undefined)).verdict, "PASS");
});

test("JU1: contar con un vecino cambiado y sin guardar no culpa a la entrega", async (t) => {
  const data = await caso(t, { antes: async (root) => { await escribe(root, "vecino.mjs", "viejo\n"); gitIn(root, ["add", "vecino.mjs"]); gitIn(root, ["commit", "-qm", "vecino"]); } });
  await escribe(data.root, "vecino.mjs", "nuevo\n");
  // Verde en la base, donde aún nadie cuenta con lo nuevo: hasta 1.8.3 salía CAUSADO.
  const entregado = (await data.run()).rounds[0].developer.diff.changed_paths[0];
  const result = await data.juzgar(async ({ tree, label }) => {
    if (label.startsWith("validation:") || !existsSync(join(tree, entregado))) return { exit_code: 0 };
    return { exit_code: (await readFile(join(tree, "vecino.mjs"), "utf8")).includes("nuevo") ? 0 : 1, stderr: "vecino viejo" };
  });
  assert.deepEqual([result.verdict, result.blocked_by, result.unsaved], ["BLOCKED", "unsaved", ["vecino.mjs"]]);
  assert.equal((await data.run()).round, 1);
});

test("JU1: con algo sin guardar que no lo explica, un fallo antiguo se sigue reconociendo y uno de la entrega la reprueba", async (t) => {
  for (const [antiguo, status, verdict] of [[true, "PREEXISTENTE", "PASS"], [false, "CAUSADO", "FAIL"]]) {
    const data = await caso(t);
    await escribe(data.root, "suelto.txt", "no tiene que ver\n");
    const entregado = (await data.run()).rounds[0].developer.diff.changed_paths[0];
    const bases = [];
    const result = await data.juzgar(async ({ tree, label, against }) => {
      if (label.startsWith("validation:")) return { exit_code: 0 };
      if (against === "base") bases.push(existsSync(join(tree, "suelto.txt")));
      return { exit_code: antiguo || existsSync(join(tree, entregado)) ? 1 : 0, stderr: "rojo" };
    });
    assert.equal(result.verdict, verdict);
    assert.equal((await data.run()).rounds[0].audit.acceptance_comparison.status, status);
    assert.deepEqual(bases, [true], "la base se prueba también con ello, para que no falle por lo que le falta");
  }
});

test("JU1: lo que otra tarea lleva a medias no entra en la copia ni se nombra", async (t) => {
  const data = await caso(t);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-OTRA", goal: "Otra tarea que trabaja a la vez", kind: "code", risk: "medium",
    readSet: ["otra/**"], writeSet: ["otra/**"], acceptance: ["La suite termina en verde"], tests: ["node --version"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: "UNIT-OTRA", scope: { ...CODE_UNIT.scope, read_paths: ["otra/**"], write_paths: ["otra/**"] } } });
  await startCodeRun({ project: data.root, workItemId: "UNIT-OTRA" });
  await claimWorkItem({ project: data.root, id: "UNIT-OTRA", owner: "dev-otra", role: "developer" });
  await escribe(data.root, "otra/a-medias.mjs", "a medias\n");
  const vistos = [];
  const result = await data.juzgar(necesita("otra/a-medias.mjs", "", { vistos }));
  assert.equal(result.unsaved, undefined);
  assert.ok(vistos.every(([label, bien]) => !bien && label !== "acceptance:unsaved"), JSON.stringify(vistos));
});

test("JU1: una prueba que trae la propia entrega y falla no pasa por un fallo antiguo: en la base no existía", async (t) => {
  const data = await caso(t, { command: "node --test src/nueva.test.mjs", antes: async (root) => {
    await startCodeRun({ project: root, workItemId: UNIT });
    await escribe(root, "src/nueva.test.mjs", "throw new Error('rojo');\n");
  } });
  const result = await data.juzgar(async ({ label }) => ({ exit_code: label.startsWith("validation:") ? 0 : 1, stderr: "rojo" }));
  assert.equal(result.verdict, "FAIL");
  const { audit } = (await data.run()).rounds[0];
  assert.equal(audit.acceptance_comparison.status, "UNAVAILABLE");
  assert.match(audit.acceptance_comparison.reason, /src\/nueva\.test\.mjs/);
});

test("JU1: un guion que quien planifica dejó en el estado de Nilo entra en la copia si la aceptación lo nombra; si no, nada de él", async (t) => {
  const guion = ".Nilo/runtime/planning/caso/comprobar.sh";
  const data = await caso(t, { command: `bash ${guion}`, antes: (root) => escribe(root, guion, "exit 0\n") });
  assert.equal((await data.juzgar(necesita(guion, "exit 0"))).verdict, "PASS");
  assert.equal(existsSync(join(data.root, guion)), true, "quitar la copia no toca el original");
  const tree = await mountBlockTree(data.root, { block: data.block, units: [] });
  try { assert.equal(existsSync(join(tree.path, guion)), false); } finally { await tree.release(); }
});

test("JU1: si lo que falla por lo sin guardar es la suite del proyecto, tampoco llama al debugger", async (t) => {
  const data = await caso(t);
  await escribe(data.root, "tsconfig.json", "{}\n");
  const corridas = [];
  const result = await data.juzgar(async ({ tree, label }) => {
    corridas.push(label);
    return { exit_code: label === "validation:unit" && !existsSync(join(tree, "tsconfig.json")) ? 1 : 0, stderr: "falta tsconfig" };
  });
  assert.deepEqual([result.verdict, result.blocked_by, result.unsaved], ["BLOCKED", "unsaved", ["tsconfig.json"]]);
  assert.equal(corridas.filter((label) => label === "validation:unit").length, 2);
  assert.equal((await blockAuditState(data.root, data.block)).ready, "save");
});

test("JU1: la orden de guardar va por repositorio, y un fichero con claves no se manda guardar", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-unsaved-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "repos");
  await escribe(root, "svc/a b.js", "a\n");
  gitIn(join(root, "svc"), ["init", "-q"]);
  const { command, why } = unsavedNotice(root, ["raiz.txt", "svc/a b.js", "svc/.env"]);
  assert.match(command, /git -C svc add -- "a b\.js" && git -C svc commit/);
  assert.match(command, /git add -- raiz\.txt && git commit/);
  assert.doesNotMatch(command, /\.env/);
  assert.match(why, /svc\/\.env parece llevar claves: no lo guardes/);
});

test("JU1: sin git, lo que no está en ninguna instantánea también se mira", async (t) => {
  const { unsavedOutside, withUnsaved } = await import("#execution/unsaved-files");
  const parent = await mkdtemp(join(tmpdir(), "nilo-unsaved-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { applyInstallPlan, buildInstallPlan } = await import("#install/install");
  const created = join(parent, "sin-git"); await mkdir(created);
  await escribe(created, "a.txt", "a\n");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Sin git", scm: "none" }));
  const { resolveProject } = await import("#core/paths");
  const root = await resolveProject(created);
  await commitSnapshot(root, ["a.txt"], "a");
  await escribe(root, "falta.json", "{}\n");
  assert.ok((await scmFor(root).workingTreePaths()).includes("falta.json"));
  assert.ok((await unsavedOutside(root)).includes("falta.json"));
  assert.equal(await withUnsaved(root, { changes: [], unsaved: ["falta.json"] }, async (tree) => existsSync(join(tree, "falta.json")) && existsSync(join(tree, "a.txt"))), true);
  assert.match(unsavedNotice(root, ["falta.json"]).command, /^nilo work:quick .*--file falta\.json/);
});
