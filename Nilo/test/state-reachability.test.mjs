import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { updateWorkItem, workItemConstants } from "#work/work-items";
import { recordHistory } from "#work/history";
import { CODE_RUN_STATES } from "#execution/code-run";
import { unitStatusForRunState } from "#execution/code-run-status";
import { ROLE_IDS } from "#agents/roles";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Alcanzabilidad: ningún estado puede quedarse sin quién lo continúe.
 *
 * El defecto que motiva esta prueba pasó entera la suite: el run escalaba a un
 * estado cuya unit ningún rol podía reclamar, y el ciclo se paraba sin rol que
 * lo siguiera. Cada caso individual estaba probado; lo que faltaba era la
 * pregunta general. Se comprueba por la API pública, no leyendo la tabla de
 * permisos, porque la tabla no es lo que se rompe: lo que se rompe es la
 * combinación de la tabla con el estado que otro módulo escribe.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reachability-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Reachability" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ALCANCE", goal: "Unit de prueba de alcanzabilidad",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  // Una unit no aparece en AWAITING_AUDIT por generación espontánea: llega ahí
  // porque alguien entregó algo que auditar, y el auditor se admite contra ese
  // evento, no contra el estado. Reproducir esa entrega es parte de la premisa;
  // forzar el estado sin ella probaría una situación que el flujo no produce.
  const entrega = await claimWorkItem({ project: root, id: "UNIT-ALCANCE", owner: "dev-inicial", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "UNIT-ALCANCE", role: "developer", outcome: "COMPLETED",
    runId: "entrega-inicial", agentId: "dev-inicial", evidence: ["entrega que da algo que auditar"] });
  await releaseClaim({ project: root, id: "UNIT-ALCANCE", claimId: entrega.claim_id, owner: "dev-inicial" });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/**
 * ¿Le está permitido a este rol reclamar desde este estado?
 *
 * Un rechazo por permiso ("no puede reclamar ... desde ...") es lo que esta
 * prueba busca. Cualquier otro rechazo —una precondición de seguridad, una
 * dependencia sin cerrar— significa que el rol sí estaba admitido y se paró por
 * otra razón, que es una respuesta distinta y no un callejón sin salida.
 */
async function roleIsAdmitted(root, id, role) {
  try {
    const claim = await claimWorkItem({ project: root, id, owner: `owner-${role}`, role, ttlSeconds: 60 });
    await releaseClaim({ project: root, id, claimId: claim.claim_id, owner: `owner-${role}` });
    return true;
  } catch (error) {
    return !/no puede reclamar/.test(error.message);
  }
}

test("todo estado de una unit abierta admite al menos un rol que lo continúe", async (t) => {
  const data = await fixture("estados-unit"); t.after(data.cleanup);
  const abiertos = workItemConstants.statuses.filter((status) => status !== "DONE");
  assert.ok(abiertos.length >= 5, "la lista de estados salió vacía o incompleta");

  for (const status of abiertos) {
    const admitidos = [];
    for (const role of ROLE_IDS) {
      await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
      if (await roleIsAdmitted(data.root, "UNIT-ALCANCE", role)) admitidos.push(role);
    }
    assert.ok(admitidos.length, `ningún rol puede reclamar una unit en ${status}: el trabajo se queda ahí para siempre`);
  }
});

test("todo estado no terminal del ciclo de código deja la unit en un estado que alguien puede reclamar", async (t) => {
  const data = await fixture("estados-run"); t.after(data.cleanup);
  const terminales = new Set(["COMPLETED", "FAILED"]);

  for (const state of CODE_RUN_STATES) {
    // PENDING es el instante entre crear el run y abrir la primera ronda: no
    // gobierna todavía el estado de la unit.
    if (state === "PENDING") continue;
    const status = unitStatusForRunState(state, "READY");
    assert.ok(status, `el run en ${state} no dice en qué estado deja la unit`);
    if (terminales.has(state)) continue;

    const admitidos = [];
    for (const role of ROLE_IDS) {
      await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
      if (await roleIsAdmitted(data.root, "UNIT-ALCANCE", role)) admitidos.push(role);
    }
    assert.ok(admitidos.length, `un run en ${state} deja la unit en ${status}, y desde ahí no puede reclamarla nadie`);
  }
});

test("el estado en que escala el ciclo lo continúa el debugger, no quien acaba de agotar sus rondas", async (t) => {
  const data = await fixture("escalado"); t.after(data.cleanup);
  for (const state of ["ESCALATED", "DEBUGGING"]) {
    const status = unitStatusForRunState(state, "READY");
    await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
    assert.equal(await roleIsAdmitted(data.root, "UNIT-ALCANCE", "debugger"), true,
      `el debugger tiene que poder reclamar una unit con el run en ${state}`);
    await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
    assert.equal(await roleIsAdmitted(data.root, "UNIT-ALCANCE", "developer"), false,
      `un run en ${state} agotó su presupuesto: reclamarlo como developer gastaría rondas sobre el mismo fallo`);
  }
});
