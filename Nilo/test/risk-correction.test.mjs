import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * Corregir el riesgo declarado de una unit deja constancia (10.0.0: con
 * `work:update` y en `changes[]`; antes `work:risk` y `risk_corrections`).
 * Medido en `products/audit`: units que se declararon por debajo de lo que su
 * alcance implicaba esquivaron al auditor. Reescribir `risk` a secas borraría
 * esa evidencia; la constancia dice "se declaró high y se corrigió".
 */

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "harness-risk-correction-"));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Riesgo" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-R", goal: "Unit para corregir su riesgo declarado",
    risk: "high", readSet: ["src/**"], writeSet: ["src/auth/session.ts"],
    acceptance: ["El login sigue funcionando"], tests: ["npm test"] });
  // Sin superficie que fije suelo: sirve para encadenar correcciones al alza.
  await addAuthorizedWorkItem({ project: root, id: "UNIT-LIBRE", goal: "Unit sin superficie que fije suelo",
    risk: "low", readSet: ["src/**"], writeSet: ["src/reports/pdf.js"],
    acceptance: ["Genera el informe"], tests: ["npm test"] });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const ref = async (root, id) => (await getWorkItem(root, id)).item.id;
const corregir = async (root, id, risk, reason) => updateAuthorizedUnit({ project: root, id: await ref(root, id), spec: { risk }, reason });

test("corregir el riesgo anota la correccion en vez de borrar el pasado", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { item: next, change } = await corregir(data.root, "UNIT-R", "critical", "el alcance toca sesion y se declaro por debajo");

  assert.equal(next.risk, "critical");
  // Lo importante: el registro dice "se declaro high y se corrigio", no
  // "siempre fue critical". Borrar eso eliminaria la evidencia de que el
  // control se esquivo.
  assert.equal(next.changes.length, 1);
  assert.deepEqual(change, next.changes[0]);
  assert.deepEqual(change.fields, ["risk"]);
  assert.deepEqual(change.previous, { risk: "high" });
  assert.equal(change.agent_id, "test-planner", "la corrige el planner que tiene la autoridad, no el propietario del perfil");
  assert.match(change.reason, /se declaro por debajo/);
  assert.equal(change.status_when_changed, "READY");
  assert.ok(Date.parse(change.changed_at));

  // Persiste, y una segunda correccion se acumula sin pisar la primera.
  assert.equal((await getWorkItem(data.root, next.id)).item.changes.length, 1);
  await corregir(data.root, "UNIT-LIBRE", "medium", "se eleva porque el cambio toca mas de lo previsto");
  const { item: second } = await corregir(data.root, "UNIT-LIBRE", "high", "se eleva otra vez tras revisar el impacto real");
  assert.deepEqual(second.changes.map((entry) => `${entry.previous.risk}->${second.risk}`), ["low->high", "medium->high"]);

  // `l5` no se alcanza solo corrigiendo el riesgo: exige perfil de seguridad.
  await assert.rejects(() => corregir(data.root, "UNIT-LIBRE", "l5", "intento de saltar a l5 sin perfil de seguridad"),
    /WORK-UPDATE-INVALID: work-item L5 requiere perfil security/);
});

test("bajar el riesgo por debajo del alcance se rechaza", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Subir no necesita mas que una razon; bajar exige que el alcance lo sostenga,
  // porque bajarse el riesgo es como se esquiva al auditor.
  await assert.rejects(() => corregir(data.root, "UNIT-R", "low", "intento de bajar el riesgo sin acotar el alcance"),
    /WORK-UPDATE-RISK-BELOW-SCOPE/);
  assert.equal((await getWorkItem(data.root, await ref(data.root, "UNIT-R"))).item.risk, "high");
});

test("la correccion exige razon, y rechaza un no-cambio", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(() => corregir(data.root, "UNIT-R", "critical", "corta"), /reason/);
  await assert.rejects(() => corregir(data.root, "UNIT-R", "high", "no cambia nada en absoluto"), /WORK-UPDATE-UNCHANGED/);
  await assert.rejects(() => corregir(data.root, "UNIT-R", "extremo", "un nivel de riesgo que no existe"), /WORK-UPDATE-INVALID: work-item.risk desconocido/);
});
