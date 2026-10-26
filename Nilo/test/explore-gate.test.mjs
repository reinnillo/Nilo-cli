import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation, startAgentSession } from "#agents/agents";
import { claimWorkItem } from "#work/claims";
import { recordRoleOutcome } from "#work/history";
import { AUTHORIZE, DENY, answerQuestions, listHumanGates, pendingQuestions, readHumanGate, requireAuthorization, unitHolds } from "#work/human-gate";
import { getWorkItem } from "#work/work-items";
import { readMemory } from "#knowledge/memory";
import { listQualityValidations } from "#quality/quality-validations";
import { deployCommand } from "#execution/deploy";
import { readUiPaths } from "#work/ui-paths";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { technicalFragments } from "#core/plain-language";
import { recordProbe } from "#knowledge/probes";
import { readExplorationFinding, recordExplorationFinding } from "#knowledge/findings-ledger";
import { EXPLORATION_INITIATIVE, applyExploration, classifyExploration, startExploration, verifyExploration } from "#knowledge/explore";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-gate-explorar-${process.pid}`);
const PLANNER = "clasificador-a";

let sequence = 0;
async function probe(root, type, summary) {
  sequence += 1;
  return (await recordProbe(root, { schema_version: "1.0.0", id: `${type}-${String(sequence).padStart(8, "0")}`, type, host: "local", platform: "linux",
    params: {}, started_at: new Date().toISOString(), status: "ok", reason: null, exit_code: 0, output: `salida ${sequence}`, summary })).id;
}

/** Una exploración con sus exploradores entregados y hallazgos de cada forma: dos que mutan, una mejora y uno que no pide nada. */
export async function classifiedFixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-gate-explorar-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "web", "dist.prev-1"), { recursive: true });
  await writeFile(join(created, "web", "dist.prev-1", "index.html"), "<html></html>\n", "utf8");
  await mkdir(join(created, "infra"), { recursive: true });
  await writeFile(join(created, "infra", "app.conf"), "server { location /old { proxy_pass http://127.0.0.1:4000; } }\n", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Gate", scm: "none" }));
  const root = await resolveProject(created);
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true });
  const opened = await startExploration({ project: root, sessionId: session.session_id });
  const usage = await probe(root, "usage", { in_use: false });
  const ports = await probe(root, "ports", { listening: [80, 3000] });
  const proxy = await probe(root, "proxy", { routes: [{ location: "/old", ports: [4000], listening: false }] });
  const findings = {};
  findings.resto = (await recordExplorationFinding({ project: root, input: { dimension: "operacion", category: "resto", class: "vigente", severity: "baja",
    subject: "web/dist.prev-1", title: "Una copia vieja de la web sigue guardada", proof: "Nadie la usa y es igual a una versión de hace un año",
    consequence: "Nada deja de funcionar y el repositorio queda más limpio", impact: "web/dist.prev-1 ocupa 40 MB", action: "git rm -r web/dist.prev-1",
    mutates: true, effect: "repositorio", deletes: true, paths: ["web/dist.prev-1"], evidence: [{ probe: usage }, { source: "web/dist.prev-1/index.html:1" }] } })).finding;
  findings.ruta = (await recordExplorationFinding({ project: root, input: { dimension: "topologia", category: "ruta-del-proxy", class: "caida-o-exposicion",
    severity: "alta", subject: "location /old", title: "Una dirección vieja de la web lleva a un servicio apagado",
    proof: "La dirección apunta a un servicio que ya no responde", consequence: "Quien la visite dejará de ver un error y recibirá la página principal",
    impact: "location /old → 127.0.0.1:4000 sin listener", action: "quitar location /old de infra/app.conf y recargar nginx",
    mutates: true, effect: "produccion", paths: ["infra/app.conf"], smoke: ["https://app.example/", "https://app.example/old"], evidence: [{ probe: proxy }, { probe: ports }] } })).finding;
  findings.mejora = (await recordExplorationFinding({ project: root, input: { dimension: "pruebas", category: null, class: "mejora", severity: "alta",
    subject: "pruebas de punta a punta", title: "No hay pruebas que recorran la aplicación entera", proof: "El repositorio sólo tiene pruebas sueltas",
    impact: "sin e2e", action: "añadir playwright", evidence: [{ probe: ports }] } })).finding;
  findings.vigente = (await recordExplorationFinding({ project: root, input: { dimension: "arquitectura", class: "vigente", severity: "baja",
    subject: "servicios", title: "La web y la API corren en la misma máquina", proof: "Las dos escuchan en ella", impact: "80 y 3000", action: "ninguna",
    discovered: { validation: { id: "suite-web", category: "unit", command: "npm test" }, deploy_command: "npm run deploy", ui_paths: ["web/src/**"] },
    evidence: [{ probe: ports }] } })).finding;
  for (const { unit } of opened.explorers) {
    await claimWorkItem({ project: root, id: unit, owner: "explorador", role: "planner" });
    await recordRoleOutcome({ project: root, id: unit, role: "planner", outcome: "COMPLETED", agentId: "explorador" });
  }
  await createDelegation({ project: root, sessionId: session.session_id, id: opened.planning_unit, role: "planner", agentId: PLANNER, mode: "sequential",
    objective: "Clasificar los hallazgos de la exploración" });
  const claim = await claimWorkItem({ project: root, id: opened.planning_unit, owner: PLANNER, role: "planner" });
  return { root, session, opened, findings, claim };
}

/**
 * G1 (18.0.0): lo que muta y cada mejora llegan al Human-Gate en un solo lote,
 * compuesto por Nilo en palabras de todos los días, y retienen sólo la unit que
 * clasifica.
 */
test("explore:classify lleva al Human-Gate en un solo lote lo que muta y cada mejora, y nada más", async (t) => {
  const { root, opened, findings } = await classifiedFixture(t);
  await assert.rejects(classifyExploration({ project: root, agentId: "otro" }), /EXPLORE-AUTHORITY/);
  const result = await classifyExploration({ project: root, agentId: PLANNER });
  assert.deepEqual(result.asked.map((entry) => [entry.finding, entry.kind]),
    [[findings.resto.id, "authorization"], [findings.ruta.id, "authorization"], [findings.mejora.id, "decision"]], "lo que no muta ni mejora no se pregunta");
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  const pending = pendingQuestions(gate);
  assert.equal(pending.length, 3);
  assert.equal(new Set(pending.map((question) => question.opened_at)).size, 1, "un solo lote, no a goteo");
  const listed = await listHumanGates({ project: root });
  assert.deepEqual(listed.initiatives.find((entry) => entry.initiative_id === EXPLORATION_INITIATIVE).questions.map((question) => question.id),
    pending.map((question) => question.id));
  for (const question of pending) {
    const read = [question.header, question.question, ...question.options.flatMap((option) => [option.label, option.description])];
    assert.deepEqual(read.flatMap(technicalFragments), [], `${question.id} va en palabras de todos los días`);
    assert.deepEqual(question.affects, [opened.planning_unit]);
    assert.match(question.key, /^explore:h-\d{3}$/);
  }
  const resto = pending.find((question) => question.key === `explore:${findings.resto.id.toLowerCase()}`);
  assert.equal(resto.question, "Una copia vieja de la web sigue guardada. Prueba: Nadie la usa y es igual a una versión de hace un año. "
    + "Si se hace: Nada deja de funcionar y el repositorio queda más limpio. ¿Lo autorizas?", "qué es, la prueba y qué pasa si se hace");
  assert.equal(pending.find((question) => question.kind === "decision").recommended, "Llevarla al trabajo", "una mejora alta se recomienda llevar");
  assert.equal((await readExplorationFinding(root, findings.resto.id)).gate.question_id, resto.id);
  assert.equal(unitHolds(gate, opened.planning_unit, ["work", "close"]).length, 3, "retiene la unit que clasifica hasta la respuesta");
  await assert.rejects(classifyExploration({ project: root, agentId: PLANNER }), /EXPLORE-CLASSIFIED/);
  await assert.rejects(recordExplorationFinding({ project: root, id: findings.resto.id, input: { ...findings.resto, evidence: findings.resto.evidence.map((entry) => entry.probe ? { probe: entry.probe } : { source: `${entry.file}:${entry.line}` }) } }),
    /FINDING-ASKED/, "lo preguntado no se reescribe: es lo que respondió el propietario");
});

/**
 * C1 (18.0.0): con el lote respondido, la limpieza autorizada nace ligada a su
 * pregunta; una denegada no crea nada.
 */
test("explore:apply crea la limpieza sólo de lo autorizado, ligada a su pregunta, y explore:verify es su aceptación", async (t) => {
  const { root, opened, findings } = await classifiedFixture(t);
  await classifyExploration({ project: root, agentId: PLANNER });
  await assert.rejects(applyExploration({ project: root, agentId: PLANNER }), /EXPLORE-AWAITING-OWNER/, "sin las respuestas no se planifica nada");
  const question = async (finding) => (await readExplorationFinding(root, finding.id)).gate.question_id;
  await answerQuestions(root, EXPLORATION_INITIATIVE, [
    { question_id: await question(findings.resto), choice: AUTHORIZE },
    { question_id: await question(findings.ruta), choice: DENY },
    { question_id: await question(findings.mejora), choice: "Llevarla al trabajo" }], { via: "cli" });
  const applied = await applyExploration({ project: root, agentId: PLANNER });
  assert.deepEqual(applied.created.map((entry) => entry.findings), [[findings.resto.id]], "sólo lo autorizado tiene unit");
  assert.deepEqual(applied.denied, [findings.ruta.id]);
  const [{ unit: cleanup }] = applied.created;
  const { item } = await getWorkItem(root, cleanup);
  assert.equal(item.kind, "code");
  assert.deepEqual(item.code_unit.scope.write_paths, ["web/dist.prev-1/**"], "sólo las rutas del hallazgo");
  assert.equal(item.code_unit.acceptance.test_command, `nilo explore:verify --finding ${findings.resto.id}`);
  const { tree } = await readInitiativeTree(root, EXPLORATION_INITIATIVE);
  assert.equal(locateUnitInTree(tree, cleanup).phase.kind, "desarrollo");

  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  const byId = (id) => gate.questions.find((entry) => entry.id === id);
  assert.deepEqual(byId(await question(findings.resto)).affects, [opened.planning_unit, cleanup].sort(), "affects apunta a la unit de limpieza");
  assert.deepEqual(byId(await question(findings.ruta)).affects, [opened.planning_unit], "la denegada no se liga a nada");
  assert.equal((await requireAuthorization(root, cleanup)).question_id, await question(findings.resto), "requireAuthorization la encuentra respondida");
  assert.equal(pendingQuestions(gate).length, 0, "no se añadió ninguna pregunta al ejecutar");
  assert.equal((await readExplorationFinding(root, findings.resto.id)).cleanup_unit, cleanup);
  assert.equal((await readExplorationFinding(root, findings.ruta.id)).decision, "denied");
  assert.equal((await readExplorationFinding(root, findings.mejora.id)).decision, "approved");
  await assert.rejects(applyExploration({ project: root, agentId: PLANNER }), /EXPLORE-APPLIED/);

  const before = await verifyExploration({ project: root, findings: [findings.resto.id, findings.ruta.id] });
  assert.equal(before.ok, false);
  assert.match(before.results[0].problems.join("; "), /sigue existiendo/);
  assert.match(before.results[1].problems.join("; "), /no tiene unit de limpieza/);
  await rm(join(root, "web", "dist.prev-1"), { recursive: true, force: true });
  assert.deepEqual(await verifyExploration({ project: root, findings: [findings.resto.id] }), { ok: true, results: [{ finding: findings.resto.id, ok: true }] });
});

test("lo que toca producción se entrega como un programa auditado en la fase de entrega", async (t) => {
  const { root, findings } = await classifiedFixture(t);
  await classifyExploration({ project: root, agentId: PLANNER });
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  await answerQuestions(root, EXPLORATION_INITIATIVE, pendingQuestions(gate).map((entry) => ({ question_id: entry.id,
    choice: entry.kind === "authorization" ? AUTHORIZE : "Más adelante" })), { via: "cli" });
  const applied = await applyExploration({ project: root, agentId: PLANNER });
  const production = applied.created.find((entry) => entry.findings.includes(findings.ruta.id));
  const { item } = await getWorkItem(root, production.unit);
  assert.deepEqual({ kind: item.kind, risk: item.risk, write: item.write_set }, { kind: "general", risk: "high", write: [".Nilo/exploration/programs"] },
    "un programa en .Nilo que audita el auditor");
  assert.match(item.acceptance.join("\n"), /respalda, prueba \(nginx -t o equivalente\), recarga y vuelve atrás/);
  assert.match(item.acceptance.join("\n"), /diff: lo que cambiaría frente a lo vivo, sin comentarios/);
  const { tree } = await readInitiativeTree(root, EXPLORATION_INITIATIVE);
  // La exploración ya cerrada se archiva; la limpieza va detrás de la clasificación, primero los repos.
  assert.deepEqual(tree.phases.map((phase) => phase.kind), ["planeacion", "desarrollo", "entrega", "verificacion"]);
  assert.equal((await readExplorationFinding(root, findings.mejora.id)).decision, "later");
});

/** C2 (18.0.0): la verificación hace humo de lo afectado y deja registrado lo que quedó. */
test("la limpieza autorizada termina en una verificación del auditor con el humo de cada sitio afectado", async (t) => {
  const { root, findings } = await classifiedFixture(t);
  await classifyExploration({ project: root, agentId: PLANNER });
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  await answerQuestions(root, EXPLORATION_INITIATIVE, pendingQuestions(gate).map((entry) => ({ question_id: entry.id,
    choice: entry.kind === "authorization" ? AUTHORIZE : "Descartarla" })), { via: "cli" });
  const applied = await applyExploration({ project: root, agentId: PLANNER });
  const { item } = await getWorkItem(root, applied.verification);
  assert.deepEqual({ role: item.assigned_role, kind: item.kind, deliverable: item.deliverable }, { role: "auditor", kind: "general", deliverable: "report" });
  const contract = item.acceptance.join(" | ");
  assert.ok(contract.includes("https://app.example/, https://app.example/old"), "el humo de cada sitio afectado, por sonda");
  assert.ok(contract.includes(findings.ruta.id + " (location /old)"), "lo que debía cerrarse");
  assert.match(contract, /nilo memory:add/);
  assert.match(contract, /--rollback TEXT/);
  const { tree } = await readInitiativeTree(root, EXPLORATION_INITIATIVE);
  assert.equal(locateUnitInTree(tree, applied.verification).phase.kind, "verificacion", "va detrás de la limpieza");
  assert.equal((await readExplorationFinding(root, findings.mejora.id)).decision, "dropped");
});


/** S1 (18.0.0): lo descubierto llega a donde el flujo lo lee. */
test("clasificar deja la memoria por dimensión con sus fuentes, el mapa, la validación, el despliegue y las rutas de interfaz", async (t) => {
  const { root } = await classifiedFixture(t);
  const { outputs } = await classifyExploration({ project: root, agentId: PLANNER });
  assert.deepEqual(outputs.memory, ["exploracion-topologia", "exploracion-arquitectura", "exploracion-pruebas", "exploracion-operacion", "exploracion-mapa"]);
  const memory = await readMemory(root);
  const operation = memory.find((entry) => entry.name === "exploracion-operacion");
  assert.ok(operation.sources.some((source) => source.path === "web/dist.prev-1/index.html" && /^[0-9a-f]{64}$/.test(source.sha256)), "cita sus fuentes con hash");
  assert.ok(operation.sources.some((source) => source.path.startsWith(".Nilo/exploration/probes/")), "y el registro de cada sonda");
  assert.match(memory.find((entry) => entry.name === "exploracion-mapa").description, /^Mapa del ecosistema: .*puertos 80, 3000/);
  assert.deepEqual(outputs.validations, { added: ["suite-web"], kept: [] });
  assert.ok((await listQualityValidations(root)).validations.some((entry) => entry.id === "suite-web" && entry.command === "npm test"));
  assert.deepEqual(outputs.deploy, { status: "configured", command: "npm run deploy" });
  assert.equal(await deployCommand(root), "npm run deploy");
  assert.deepEqual(await readUiPaths(root), ["web/src/**"]);
});
