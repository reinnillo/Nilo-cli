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
import { classifiedFixture, classifierSession } from "./support/exploration.mjs";
import { applyExploration, classifyExploration, startExploration, verifyExploration } from "#knowledge/explore";
import { EXPLORATION_INITIATIVE } from "#knowledge/exploration-gate";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-gate-explorar-${process.pid}`);
/**
 * G1 (18.0.0): lo que muta y cada mejora llegan al Human-Gate en un solo lote,
 * compuesto por Nilo en palabras de todos los días, y retienen sólo la unit que
 * clasifica.
 */
test("explore:classify lleva al Human-Gate en un solo lote lo que muta y cada mejora, y nada más", async (t) => {
  const { root, opened, findings } = await classifiedFixture(t);
  await assert.rejects(classifyExploration({ project: root, sessionId: "otro" }), /PLANNING-AUTHORITY-SESSION-REQUIRED/);
  const result = await classifyExploration({ project: root, sessionId: classifierSession(root) });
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
  await assert.rejects(classifyExploration({ project: root, sessionId: classifierSession(root) }), /EXPLORE-CLASSIFIED/);
  await assert.rejects(recordExplorationFinding({ project: root, id: findings.resto.id, input: { ...findings.resto, evidence: findings.resto.evidence.map((entry) => entry.probe ? { probe: entry.probe } : { source: `${entry.file}:${entry.line}` }) } }),
    /FINDING-ASKED/, "lo preguntado no se reescribe: es lo que respondió el propietario");
});

/**
 * C1 (18.0.0): con el lote respondido, la limpieza autorizada nace ligada a su
 * pregunta; una denegada no crea nada.
 */
test("explore:apply crea la limpieza sólo de lo autorizado, ligada a su pregunta, y explore:verify es su aceptación", async (t) => {
  const { root, opened, findings } = await classifiedFixture(t);
  await classifyExploration({ project: root, sessionId: classifierSession(root) });
  await assert.rejects(applyExploration({ project: root, sessionId: classifierSession(root) }), /EXPLORE-AWAITING-OWNER/, "sin las respuestas no se planifica nada");
  const question = async (finding) => (await readExplorationFinding(root, finding.id)).gate.question_id;
  await answerQuestions(root, EXPLORATION_INITIATIVE, [
    { question_id: await question(findings.resto), choice: AUTHORIZE },
    { question_id: await question(findings.ruta), choice: DENY },
    { question_id: await question(findings.mejora), choice: "Llevarla al trabajo" }], { via: "cli" });
  const applied = await applyExploration({ project: root, sessionId: classifierSession(root) });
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
  await assert.rejects(applyExploration({ project: root, sessionId: classifierSession(root) }), /EXPLORE-APPLIED/);

  const before = await verifyExploration({ project: root, findings: [findings.resto.id, findings.ruta.id] });
  assert.equal(before.ok, false);
  assert.match(before.results[0].problems.join("; "), /sigue existiendo/);
  assert.match(before.results[1].problems.join("; "), /no tiene unit de limpieza/);
  await rm(join(root, "web", "dist.prev-1"), { recursive: true, force: true });
  assert.deepEqual(await verifyExploration({ project: root, findings: [findings.resto.id] }), { ok: true, results: [{ finding: findings.resto.id, ok: true }] });
});

test("lo que toca producción se entrega como un programa auditado en la fase de entrega", async (t) => {
  const { root, findings } = await classifiedFixture(t);
  await classifyExploration({ project: root, sessionId: classifierSession(root) });
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  await answerQuestions(root, EXPLORATION_INITIATIVE, pendingQuestions(gate).map((entry) => ({ question_id: entry.id,
    choice: entry.kind === "authorization" ? AUTHORIZE : "Más adelante" })), { via: "cli" });
  const applied = await applyExploration({ project: root, sessionId: classifierSession(root) });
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
  await classifyExploration({ project: root, sessionId: classifierSession(root) });
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  await answerQuestions(root, EXPLORATION_INITIATIVE, pendingQuestions(gate).map((entry) => ({ question_id: entry.id,
    choice: entry.kind === "authorization" ? AUTHORIZE : "Descartarla" })), { via: "cli" });
  const applied = await applyExploration({ project: root, sessionId: classifierSession(root) });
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
  const { outputs } = await classifyExploration({ project: root, sessionId: classifierSession(root) });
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
