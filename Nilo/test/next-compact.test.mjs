import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { syncAgentIntegration } from "#agents/hooks";
import { openFollowUps } from "#work/block-record";
import { compactNext, nextAction } from "#work/next";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";

/**
 * NX1: la salida compacta de `next` crece con la initiative de la sesión, no con
 * el proyecto, y entre turnos el hook manda sólo las secciones que cambiaron.
 * En ITResolve `next` devolvió 73 739 bytes, con un seguimiento de cada
 * initiative ajena repetido en cada turno.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-compacto-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

/** La cota de `next:compact` en context-budget: la misma para el proyecto pequeño y el grande. */
const NEXT_COMPACT_MAX = 1_650;
const OWN = "propia";

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-compacto-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Compacto" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, initiativeId: OWN, goal: "Objetivo verificable: la unit de la sesión", kind: "general", assignedRole: "orchestrator",
    risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda hecho"], tests: ['node -e "process.exit(0)"'] });
  return root;
}

/** Un seguimiento abierto de un bloque de `initiative`, como lo deja una auditoría. */
const seguimiento = (root, initiative, index) => openFollowUps(root, `${initiative}/B-000`, [{ kind: "missing-validation", category: `e2e-${index}`,
  detail: `falta una validación e2e de la categoría e2e-${index}: el bloque se aceptó sin probar el recorrido completo de su pantalla` }]);

/** 10 initiatives ajenas con 2 seguimientos cada una, y uno de la propia. */
async function grande(root) {
  for (let initiative = 0; initiative < 10; initiative += 1) for (let index = 0; index < 2; index += 1) await seguimiento(root, `ajena-${initiative}`, index);
  await seguimiento(root, OWN, 99);
}

const nilo = (root, args) => execFileSync(process.execPath, [CLI, ...args, "--project", root], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

test("NX1: con 10 initiatives y 20 seguimientos ajenos, la compacta cumple la misma cota; lo ajeno va contado y --detail lo da entero", async (t) => {
  const root = await proyecto(t);
  const pequeño = compactNext(await nextAction({ project: root }));
  await grande(root);
  const completo = await nextAction({ project: root });
  assert.equal(completo.blockers.filter((blocker) => blocker.code === "BLOCK-FOLLOW-UP").length, 21, "la completa no cambia: lo trae todo");
  const compacto = compactNext(completo);
  t.diagnostic(`next compacto: ${bytes(pequeño)} bytes con una unit, ${bytes(compacto)} con 10 initiatives ajenas; completo ${bytes(completo)}`);
  assert.ok(bytes(compacto) <= NEXT_COMPACT_MAX, `la compacta mide ${bytes(compacto)} bytes`);
  assert.equal(compacto.active.initiative_id, OWN);
  assert.deepEqual(compacto.blockers.map((blocker) => blocker.block), [`${OWN}/B-000`], "el seguimiento de la propia va entero");
  assert.deepEqual(compacto.elsewhere.blockers, { "BLOCK-FOLLOW-UP": 20 });
  assert.match(compacto.elsewhere.detail, /^nilo next --detail blockers$/);

  const detalle = JSON.parse(nilo(root, ["next", "--detail", "blockers"]));
  assert.equal(detalle.detail, "blockers");
  assert.equal(detalle.blockers.filter((blocker) => blocker.code === "BLOCK-FOLLOW-UP").length, 21);
  assert.throws(() => nilo(root, ["next", "--detail", "todo"]), /NEXT-DETAIL-UNKNOWN/);
});

async function hookRunner(root) {
  const handler = join(root, ".Nilo", "hooks", "claude-context-hook.mjs");
  return (event) => new Promise((resolve) => {
    const child = execFile(process.execPath, [handler], { cwd: root }, (error, stdout) => {
      assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
      resolve(JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? null);
    });
    child.stdin.end(JSON.stringify({ hook_event_name: event, cwd: root, session_id: "sesion-nx1" }));
  });
}

test("NX1/RD4: un cambio ajeno no interrumpe; uno de la sesión lleva sólo su sección y los nombres de las demás; sin caché, el estado completo", async (t) => {
  const root = await proyecto(t);
  await grande(root);
  await syncAgentIntegration({ project: root, apply: true });
  const hook = await hookRunner(root);
  const inicio = await hook("SessionStart");
  assert.match(inicio, /manda este payload/);
  assert.equal(await hook("UserPromptSubmit"), null, "sin cambios, el turno no lleva nada");

  // Un seguimiento más de una initiative ajena sólo cambia lo que hay en otra parte: no toca a la sesión (RD4).
  await seguimiento(root, "ajena-0", 7);
  assert.equal(await hook("UserPromptSubmit"), null, "lo de otra initiative no interrumpe a la sesión");
  assert.match(nilo(root, ["next", "--compact"]), /"BLOCK-FOLLOW-UP":21/, "y sigue entero en nilo next");

  // Uno de la initiative de la sesión sí viaja, y sólo su sección.
  await seguimiento(root, OWN, 100);
  const turno = await hook("UserPromptSubmit");
  const [cabecera, cuerpo] = turno.split("\n");
  assert.match(cabecera, /^<nilo-estado-autoritativo cambio="si" igual="[^"]*\bactive\b[^"]*">$/);
  assert.match(cabecera, /igual="[^"]*\bnext\b/);
  const delta = JSON.parse(cuerpo);
  assert.deepEqual(Object.keys(delta), ["blockers"], "sólo viaja la sección que cambió");
  assert.ok(delta.blockers.every((entry) => entry.block === `${OWN}/B-000`), "con sólo lo de la sesión");
  assert.doesNotMatch(cabecera, /elsewhere/, "lo ambiental no se compara ni se nombra");
  assert.doesNotMatch(cuerpo, /"(active|next|elsewhere)"/, "lo que sigue igual no viaja");

  // Sin caché (otra sesión, /clear, compactar), el estado completo como hasta ahora.
  for (const event of ["SessionStart", "PreCompact"]) assert.match(await hook(event), /manda este payload/);
});
