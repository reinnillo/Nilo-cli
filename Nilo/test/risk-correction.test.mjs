import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem, correctWorkItemRisk, getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem, correctAuthorizedWorkItemRisk } from "./support/planning.mjs";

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

test("corregir el riesgo anota la correccion en vez de borrar el pasado", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const next = await correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-R", risk: "critical",
    correctedBy: "reinnillo", reason: "el alcance toca sesion y se declaro por debajo" });

  assert.equal(next.risk, "critical");
  // Lo importante: el registro dice "se declaro high y se corrigio", no
  // "siempre fue critical". Borrar eso eliminaria la evidencia de que el
  // control se esquivo.
  assert.equal(next.risk_corrections.length, 1);
  const correction = next.risk_corrections[0];
  assert.equal(correction.from, "high");
  assert.equal(correction.to, "critical");
  assert.equal(correction.corrected_by, "reinnillo");
  assert.match(correction.reason, /se declaro por debajo/);
  assert.equal(correction.status_when_corrected, "READY");
  assert.ok(Date.parse(correction.corrected_at));

  // Persiste, y una segunda correccion se acumula sin pisar la primera.
  const reloaded = (await getWorkItem(data.root, "UNIT-R")).item;
  assert.equal(reloaded.risk_corrections.length, 1);
  await correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-LIBRE", risk: "medium",
    correctedBy: "reinnillo", reason: "se eleva porque el cambio toca mas de lo previsto" });
  const second = await correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-LIBRE", risk: "high",
    correctedBy: "reinnillo", reason: "se eleva otra vez tras revisar el impacto real" });
  assert.deepEqual(second.risk_corrections.map((entry) => `${entry.from}->${entry.to}`), ["low->medium", "medium->high"]);

  // `l5` no se alcanza solo corrigiendo el riesgo: exige perfil de seguridad.
  await assert.rejects(() => correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-LIBRE", risk: "l5",
    correctedBy: "reinnillo", reason: "intento de saltar a l5 sin perfil de seguridad" }),
  /L5 requiere perfil security/);
});

test("bajar el riesgo por debajo del alcance se rechaza", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Subir no necesita mas que una razon; bajar exige que el alcance lo sostenga,
  // porque bajarse el riesgo es como se esquiva al auditor.
  await assert.rejects(() => correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-R", risk: "low",
    correctedBy: "reinnillo", reason: "intento de bajar el riesgo sin acotar el alcance" }),
  /RISK-CORRECTION-BELOW-SCOPE/);
  assert.equal((await getWorkItem(data.root, "UNIT-R")).item.risk, "high");
});

test("la correccion exige autor y razon, y rechaza un no-cambio", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(() => correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-R", risk: "critical",
    correctedBy: "x", reason: "una razon suficientemente larga" }), /corrected-by/);
  await assert.rejects(() => correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-R", risk: "critical",
    correctedBy: "reinnillo", reason: "corta" }), /reason/);
  await assert.rejects(() => correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-R", risk: "high",
    correctedBy: "reinnillo", reason: "no cambia nada en absoluto" }), /ya está declarado high/);
});
