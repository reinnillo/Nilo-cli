import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { deployOutcome } from "#execution/deploy";
import { workChanges } from "#view/changes";
import { projectView } from "#view/project-view";
import { claimWorkItem } from "#work/claims";
import { addQuestions, answerQuestions } from "#work/human-gate";
import { ownerWaits } from "#work/owner-words";
import { updateWorkItem } from "#work/work-items";
import { initRepository } from "./support/git-repo.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { pageView } from "./support/view-page.mjs";

/** F1 (1.8.0): «Ahora» dice por qué espera cada cosa y qué hace falta, con la decisión de `next` y sin decidir nada. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-ahora-${process.pid}`);
const INITIATIVE = "ahora";
const plain = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-ahora-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10 }));
  const created = join(parent, "project");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ahora" }));
  return resolveProject(created);
}

async function tareas(root, goals) {
  const ids = [];
  let placement = { phaseTitle: "Exploración", phaseKind: "exploracion", blockTitle: "Bloque", blockScope: ["docs/**"] };
  for (const [index, [goal, after = [], file = `docs/${index}.md`]] of goals.entries()) {
    const added = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal, title: goal, kind: "general", assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: [file],
      dependsOn: after.map((position) => ids[position]), acceptance: ["Queda entregado"], tests: [`node -e "process.exit(0)" ${index}`], ...placement });
    placement = { phase: added.placement_review.placement.phase.id, block: added.placement_review.placement.block.id };
    ids.push(added.id);
  }
  return ids;
}

const files = async (path) => Object.fromEntries(await Promise.all((await readdir(path, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
  .map(async (entry) => [join(entry.parentPath, entry.name), (await readFile(join(entry.parentPath, entry.name))).toString("base64")])));

test("cada espera se lee en palabras simples, con lo que la retiene enlazado; lo del propietario va primero y se contesta de ahí", async (t) => {
  const root = await proyecto(t);
  const page = await pageView("now.js", "NowView");
  assert.match(plain(page(await projectView(root))), /Cuéntale al agente qué quieres construir\./, "sin trabajo también dice qué toca");

  const [first, , asked] = await tareas(root, [["Escribir la guía"], ["Revisar la guía", [0]], ["Elegir el formato"], ["Corregir la guía", [], "docs/0.md"]]);
  await claimWorkItem({ project: root, id: first, owner: "orq", role: "orchestrator" });
  const { questions: [question] } = await addQuestions(root, INITIATIVE, [{ header: "Formato", question: "¿Qué formato quieres?", affects: [asked],
    options: [{ label: "Uno", description: "El primero" }, { label: "Otro", description: "El segundo" }] }], { source: "orchestrator" });

  const before = await files(join(root, ".Nilo"));
  const view = await projectView(root);
  const html = page(view);
  assert.deepEqual(await files(join(root, ".Nilo")), before, "pintar no escribe nada");
  assert.deepEqual(view.now.waits.map((group) => group.code), ["human-gate", "dependency-open", "reservation-conflict"]);
  const waits = html.slice(html.indexOf("Qué está esperando"), html.indexOf("Lo último"));
  assert.match(plain(waits), /Hay una pregunta esperando tu respuesta.*Elegir el formato.*Contestar.*Lo que sigue espera a que termine otra tarea.*Revisar la guía Espera a Escribir la guía.*Dos tareas tocan los mismos ficheros.*Corregir la guía Va después de Escribir la guía/);
  assert.match(waits, new RegExp(`href="#/trabajo\\?unit=${encodeURIComponent(first)}"`)); assert.match(waits, /href="#\/decisiones"/);
  assert.doesNotMatch(plain(waits), /undefined|null|\[object/);

  // Al contestar, esa espera desaparece; al bloquearse una, la que depende lo dice.
  await answerQuestions(root, INITIATIVE, [{ question_id: question.id, choice: "Uno" }]);
  await updateWorkItem(root, first, { status: "BLOCKED" });
  const later = await projectView(root);
  assert.ok(!later.now.waits.some((group) => group.code === "human-gate"));
  assert.match(plain(page(later)), /se atascó/);
});

test("un plan grande se resume: cada causa se cuenta entera y nombra unas pocas", () => {
  const waits = ownerWaits([...Array.from({ length: 300 }, (_, index) => ({ unit: `U-${index}`, cause: { code: "phase-order", evidence: { phase: "P-1", open: "P-0" } } })), { unit: "U-300", cause: { code: "human-gate", since: "2026-12-25T00:00:00.000Z" } }]);
  assert.deepEqual(waits.map((group) => [group.code, group.yours, group.total, group.units.length]), [["human-gate", true, 1, 1], ["phase-order", false, 300, 6]]);
  assert.deepEqual(ownerWaits(undefined), []);
});

test("el resultado de publicar se ve, y su cambio llega en vivo", async (t) => {
  // Hasta 1.7.5 la página buscaba un campo que `deploy.json` nunca tuvo: un fallo al publicar no se veía.
  const at = "2026-12-25T10:00:00.000Z";
  assert.deepEqual([deployOutcome({}), deployOutcome({ pending: [{}] }), deployOutcome({ last: { passed: true, at } }), deployOutcome({ last: { passed: true, at }, pending: [{}] }), deployOutcome({ last: { passed: false, at }, pending: [{}] })],
    [null, "PENDING", "DEPLOYED", "PENDING", "FAILED"]);
  const root = await proyecto(t);
  const page = await pageView("now.js", "NowView");
  const save = (last) => writeFile(join(harnessPaths(root).runtime, "deploy.json"), JSON.stringify({ schema_version: "1.0.0", pending: [], last }));
  await mkdir(harnessPaths(root).runtime, { recursive: true });
  const none = await projectView(root);
  assert.match(plain(page(none)), /Nada publicado/);
  await save({ at, passed: true, exit_code: 0, blocks: [], output: "" });
  const good = await projectView(root);
  assert.match(plain(page(good)), /Publicado/);
  await save({ at, passed: false, exit_code: 1, blocks: [], output: "x", reason: "x", rolled_back: true, restored: true });
  const bad = await projectView(root);
  assert.match(plain(page(bad)), /Falló; sigue la anterior/);
  assert.deepEqual(workChanges(good, bad).filter((change) => change.entity === "deploy").map((change) => [change.from, change.to]), [["DEPLOYED", "FAILED"]]);
});
