import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { getWorkItem } from "#work/work-items";
import { validateProject } from "#validation/validate";
import { addAuthorizedWorkItem, withoutJournal } from "./support/planning.mjs";

/**
 * Migración a 19.0.0 (N3): una initiative viva que no declara su propósito y su
 * publicación queda marcada para reestructurar, con la marca que ya existe; una
 * que sí los declara no se toca. Las dependencias entre initiatives que ya había
 * se avisan en `validate`, sin error: no se para el trabajo en curso.
 */

const DECLARADA = "declarada";
const ANTERIOR = "anterior";

async function project18(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-release-19-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Diecinueve" }));
  const unit = (initiativeId, goal, extra = {}) => addAuthorizedWorkItem({ project: root, initiativeId, goal: `Objetivo verificable: ${goal}`, kind: "general",
    risk: "low", assignedRole: "orchestrator", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'], ...extra });
  const declared = await unit(DECLARADA, "publicar el aviso");
  const before = await unit(ANTERIOR, "registrar el pago");
  // Así lo dejaba 18.x: la initiative sin lo que declara y una dependencia hacia otra initiative sin terminar.
  const treePath = join(root, ".Nilo", "work", "queue", ANTERIOR, "initiative.json");
  const { purpose: _purpose, release: _release, ...tree } = JSON.parse(await readFile(treePath, "utf8"));
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}\n`);
  const unitPath = (await getWorkItem(root, before.id)).path;
  await writeFile(unitPath, `${JSON.stringify({ ...JSON.parse(await readFile(unitPath, "utf8")), depends_on: [declared.id] }, null, 2)}\n`);
  await withoutJournal(root);
  return { root, declared, before, unit };
}

const readTree = async (root, id) => JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", id, "initiative.json"), "utf8"));

test("upgrade marca la initiative que no declara propósito y publicación y no toca la que sí", async (t) => {
  const { root, before, unit } = await project18(t);
  const declaredTree = await readTree(root, DECLARADA);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  const marked = await readTree(root, ANTERIOR);
  assert.equal(marked.restructure_required.reason, "declarar propósito y publicación (19.0.0)");
  assert.deepEqual(await readTree(root, DECLARADA), declaredTree);

  // Sus units se siguen leyendo; planificar más pide reescribir el árbol declarado.
  assert.equal((await getWorkItem(root, before.id)).item.status, "READY");
  await assert.rejects(unit(ANTERIOR, "conciliar el pago", { phase: "P-000", block: "B-000" }),
    /WORK-TREE-RESTRUCTURE-REQUIRED: anterior es un árbol anterior al estándar vigente \(declarar propósito y publicación \(19\.0\.0\)\).*propósito y la publicación de la initiative \(purpose, release\)/);

  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(Object.hasOwn(await readTree(root, ANTERIOR), "restructure_required"), false, "el rollback devuelve el árbol como estaba");
});

test("validate avisa las dependencias cruzadas que ya había, sin error", async (t) => {
  const { root, declared, before } = await project18(t);
  await applyUpgrade({ project: root, apply: true });
  const report = await validateProject(root);
  assert.deepEqual(report.errors.filter((entry) => /initiative|CROSS/.test(entry)), []);
  const crossing = report.warnings.filter((entry) => entry.startsWith("WORK-DEPENDENCY-CROSS-INITIATIVE"));
  assert.equal(crossing.length, 1);
  assert.match(crossing[0], new RegExp(`${before.id} \\(anterior\\) depende de ${declared.id} \\(declarada\\), que está READY; una initiative no espera a otra`));
});
