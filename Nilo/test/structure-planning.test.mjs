import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sha256 } from "#core/json";
import { findingFingerprint, resolveInspectionFinding, upsertInspectionFinding } from "#knowledge/findings-ledger";
import { getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

// F2 (22.8.0): planificar trabajo nuevo sobre un punto caliente pide antes su
// reorganización o una decisión registrada con motivo. Lo decide la sesión que
// planifica, sin firma del propietario.

const HOT = "web/src/pages/UsoFotos.jsx";
const INITIATIVE = "fotos";

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hotspot-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "web", "src", "pages"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Puntos calientes" }));
  const root = await resolveProject(created);
  await writeFile(join(root, HOT), "export const UsoFotos = () => null;\n");
  await writeFile(join(root, "web", "src", "pages", "Otra.jsx"), "export const Otra = () => null;\n");
  return root;
}

/** El hallazgo que deja nilo inspect (C1) sobre `path`. */
async function hotspot(root, path = HOT) {
  return (await upsertInspectionFinding(root, { source: "inspection", inspection: "I-001", fingerprint: findingFingerprint(["structure", path]),
    detail_sha256: sha256(path), dimension: "estructura", category: null, class: "mejora", severity: "media", subject: path,
    title: "Un archivo acumula los cambios de muchas tareas", proof: `${path} lo han tocado 13 tareas y tiene 1.671 líneas`,
    impact: "345 → 1.671 líneas en 13 unit(s)", action: "Reorganizar", mutates: false, paths: [path], evidence: [{ file: path, lines: 1671, units: [] }],
    fix_effect: "repositorio", recorded_by: "nilo" })).finding;
}

const unit = (writes, { intent, title = "Cambiar la pantalla de fotos" } = {}) => ({
  title,
  ...(intent ? { intent } : {}),
  objective: { outcome: "La pantalla de fotos hace lo que pide la unit", non_goals: intent === "refactor" ? ["Cambiar el comportamiento de la pantalla"] : ["Tocar el servidor"] },
  scope: { read_paths: ["web/src/**"], write_paths: writes, forbidden_paths: [], max_files_changed: 2 },
  contract: { inputs: ["La pantalla actual"], outputs: [intent === "refactor" ? "La pantalla partida en piezas con la misma salida" : "Un filtro por fecha"],
    invariants: ["Las fotos se siguen viendo"], edge_cases: ["Sin fotos"] },
  implementation_guidance: { required: [], forbidden: [], references: [] },
  acceptance: { checks: ["Las pruebas de la pantalla pasan"], test_command: "node --version" },
});

const add = (root, writes, options = {}) => addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: options.goal ?? "Añadir un filtro por fecha a la pantalla de fotos",
  kind: "code", risk: "medium", codeUnit: unit(writes, options), readSet: ["web/src/**"], writeSet: writes, acceptance: ["Las pruebas de la pantalla pasan"],
  tests: ["node --version"], assignedRole: "developer", ...(options.dependsOn ? { dependsOn: options.dependsOn } : {}),
  ...(options.structureDecision ? { structureDecision: options.structureDecision } : {}) });

test("sin hallazgo de estructura, una unit sobre el archivo se planifica como siempre", async (t) => {
  const root = await fixture(t);
  assert.ok((await add(root, [HOT])).id);
});

test("con el hallazgo abierto y nada más, la unit change se rechaza nombrando el archivo, su peso y los dos remedios", async (t) => {
  const root = await fixture(t);
  const finding = await hotspot(root);
  await assert.rejects(add(root, [HOT]), (error) => {
    assert.match(error.message, /^WORK-HOTSPOT-UNADDRESSED: /);
    assert.match(error.message, new RegExp(`${finding.id}: .*1\\.671 líneas`));
    assert.match(error.message, /depends_on\) de una unit intent refactor de fotos/);
    assert.match(error.message, /structure_decision/);
    return true;
  });
  // Un glob que cubre el archivo también lo toca.
  await assert.rejects(add(root, ["web/src/pages/**"]), /WORK-HOTSPOT-UNADDRESSED/);
  // Otro archivo del mismo directorio no.
  assert.ok((await add(root, ["web/src/pages/Otra.jsx"])).id);
});

test("una reorganización sobre el punto caliente se planifica, y la unit change que depende de ella también", async (t) => {
  const root = await fixture(t);
  await hotspot(root);
  const reorganiza = await add(root, [HOT], { intent: "refactor", goal: "Reorganizar la pantalla de fotos", title: "Reorganizar la pantalla de fotos" });
  const filtro = await add(root, [HOT], { dependsOn: [reorganiza.id] });
  assert.deepEqual((await getWorkItem(root, filtro.id)).item.depends_on, [reorganiza.id]);
});

test("con una decisión con motivo, la unit change se planifica y la decisión queda en la unit", async (t) => {
  const root = await fixture(t);
  await hotspot(root);
  const created = await add(root, [HOT], { structureDecision: "El arreglo es de una línea y la reorganización ya está planificada para la semana que viene" });
  const { item } = await getWorkItem(root, created.id);
  assert.match(item.structure_decision.decision, /^El arreglo es de una línea/);
  assert.ok(Date.parse(item.structure_decision.decided_at) > 0);
  await assert.rejects(add(root, [HOT], { structureDecision: "porque sí" }), /WORK-STRUCTURE-DECISION-INVALID/);
});

test("un hallazgo resuelto ya no pide nada", async (t) => {
  const root = await fixture(t);
  const finding = await hotspot(root);
  await resolveInspectionFinding(root, finding.fingerprint, { by: "I-002" });
  assert.ok((await add(root, [HOT])).id);
});

test("work:update del contrato de una unit que escribe el punto caliente pide lo mismo, y con la decisión pasa", async (t) => {
  // La unit se planificó antes de que inspect viera el archivo; cambiar su contrato después lo ve.
  const root = await fixture(t);
  const created = await add(root, ["web/src/pages/**"]);
  await hotspot(root);
  const reason = "El filtro también ordena las fotos por fecha";
  const contract = { ...unit(["web/src/pages/**"]), id: created.id, objective: { outcome: "La pantalla filtra y ordena las fotos por fecha", non_goals: ["Tocar el servidor"] } };
  await assert.rejects(updateAuthorizedUnit({ project: root, id: created.id, reason, spec: { code_unit: contract } }), /WORK-HOTSPOT-UNADDRESSED/);
  await updateAuthorizedUnit({ project: root, id: created.id, reason, spec: { code_unit: contract,
    structure_decision: "Sólo cambia el orden de la lista; la reorganización va en su propia initiative" } });
  assert.ok((await getWorkItem(root, created.id)).item.structure_decision);
  // Cambiar algo que no es lo que escribe ni de quién depende no lo vuelve a pedir.
  await updateAuthorizedUnit({ project: root, id: created.id, reason: "El riesgo de la unit sube por tocar la pantalla principal", spec: { risk: "high" } });
});
