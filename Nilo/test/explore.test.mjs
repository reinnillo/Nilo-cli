import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { bindClaim, claimWorkItem } from "#work/claims";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { writeExplorationReport } from "#knowledge/exploration-report";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { readInitiativeTree } from "#work/unit-placement";
import { writeDecision } from "#work/reservations";
import { readGuide } from "#agents/guides";
import { DIMENSIONS, DIMENSION_IDS, EXPLORATION_GROUPS, EXPLORATION_GROUP_IDS } from "#knowledge/findings-ledger";
import { skippedGroups, startExploration } from "#knowledge/explore";
import { EXPLORATION_INITIATIVE, explorationGate } from "#knowledge/exploration-gate";
import { answerExplorationOffer, explorationOfferReason, recordExplorationOffered } from "#knowledge/exploration-offer";
import { applyNextEffects, compactNext, nextDecision } from "#work/next";
import { evaluateTurnEnd } from "#agents/relay";
import { setSessionPurpose } from "#agents/session-purpose";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { technicalFragments } from "#core/plain-language";
import { readRuns } from "#knowledge/exploration-runs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-explorar-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function exploringProject(t, { code = true } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-explorar-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  if (code) await writeFile(join(created, "src", "app.js"), "export const hola = 1;\n", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Explorar", scm: "none" }));
  const root = await resolveProject(created);
  const session = await startAgentSession({ project: root, provider: "claude" });
  return { root, sessionId: session.session_id };
}

/**
 * `nilo explore` (E2, 18.0.0): una initiative con los exploradores en un mismo
 * bloque, cada uno con sus categorías y sus sondas, y la unit que clasifica.
 * Desde 20.0.0 (E1) hay un explorer por grupo de dimensiones, en Sonnet: tres
 * arranques en vez de diez, y cada dimensión sigue cubierta por uno solo.
 */
test("explore abre la initiative con una unit del explorer por grupo de dimensiones en paralelo y la de planeacion que clasifica", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const opened = await startExploration({ project: root, sessionId });
  assert.equal(opened.initiative, EXPLORATION_INITIATIVE);
  assert.deepEqual(opened.explorers.map((entry) => entry.group), EXPLORATION_GROUP_IDS);
  assert.deepEqual(opened.explorers.flatMap((entry) => entry.dimensions).sort(), [...DIMENSION_IDS].sort(), "cada dimensión en un grupo, y en uno solo");
  const { tree } = await readInitiativeTree(root, EXPLORATION_INITIATIVE);
  assert.deepEqual(tree.phases.map((phase) => phase.kind), ["exploracion", "planeacion"]);
  const [exploring, planning] = tree.phases;
  assert.equal(exploring.blocks.length, 1, "los exploradores van en un bloque, para lanzarse a la vez");
  assert.equal(exploring.blocks[0].units.length, EXPLORATION_GROUP_IDS.length);
  assert.deepEqual(planning.blocks[0].units.map((unit) => unit.work_item_id), [opened.planning_unit]);
  for (const { unit, group, dimensions } of opened.explorers) {
    assert.deepEqual(dimensions, [...EXPLORATION_GROUPS[group].dimensions]);
    const { item } = await getWorkItem(root, unit);
    assert.deepEqual({ kind: item.kind, deliverable: item.deliverable, role: item.assigned_role, write: item.write_set },
      { kind: "general", deliverable: "report", role: "explorer", write: [".Nilo/exploration"] });
    const contract = item.acceptance.join("\n");
    for (const dimension of dimensions) {
      assert.match(contract, new RegExp(`Dimensión ${dimension}:`), `${group} cubre ${dimension}`);
      for (const category of DIMENSIONS[dimension].categories) assert.match(contract, new RegExp(category), `${dimension} declara ${category}`);
      for (const probe of DIMENSIONS[dimension].probes) assert.match(contract, new RegExp(`\\b${probe}\\b`), `${dimension} nombra la sonda ${probe}`);
    }
    assert.match(contract, /Sólo lectura: no escribe fuera de \.Nilo\//);
    assert.equal(item.created_by.session_id, sessionId, "la abre el orchestrator con su sesión");
  }
  const [run] = await readRuns(root);
  assert.deepEqual({ id: run.id, planning: run.planning_unit, groups: Object.values(run.units) }, { id: "R-001", planning: opened.planning_unit, groups: EXPLORATION_GROUP_IDS });
  await assert.rejects(startExploration({ project: root, sessionId }), /EXPLORE-OPEN/, "una corrida a la vez");
  await assert.rejects(startExploration({ project: root, sessionId: "no-existe" }), /PLANNING-AUTHORITY-SESSION-REQUIRED|EXPLORE-OPEN/);
  assert.match((await readGuide({ project: root, topic: "explore" })).content, /La verdad es lo que corre/);
});

test("el gate de escritura no deja a un explorador escribir fuera de .Nilo/, y a quien no explora no se lo cambia", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const opened = await startExploration({ project: root, sessionId });
  const explorer = opened.explorers[0].unit;
  const claim = await claimWorkItem({ project: root, id: explorer, owner: "explorador-a", role: "explorer" });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "explorador-a" });
  for (const path of ["src/app.js", "README.md", "docs/notas.md", ".claude/settings.json"]) {
    const decision = await writeDecision(root, path, { agentId: "explorador-a" });
    assert.equal(decision.decision, "deny", path);
    assert.match(decision.reason, /fase de exploración, que es de sólo lectura/);
  }
  assert.equal((await writeDecision(root, ".Nilo/exploration/drafts/h.json", { agentId: "explorador-a" })).decision, "allow");
  assert.equal((await writeDecision(root, "src/app.js", { agentId: "otro-agente" })).decision, "allow", "sólo el explorador es de sólo lectura");
  assert.equal((await writeDecision(root, "src/app.js")).decision, "allow", "el orchestrator sigue escribiendo");
});

async function otherUnit(root, sessionId) {
  return addWorkItem({ project: root, sessionId, goal: "Redactar la guía de contribución del proyecto", kind: "general", assignedRole: "orchestrator",
    deliverable: "report", writeSet: ["docs/**"], acceptance: ["La guía explica cómo proponer un cambio"], initiativeId: "otra-cosa", stream: { id: "otra-cosa", title: "Guía de contribución" },
    initiativePurpose: "Que cualquiera sepa cómo contribuir", initiativeRelease: "La guía de contribución publicada",
    phaseTitle: "Planeación", phaseKind: "planeacion", phaseDeliverable: "La guía", phaseExitCriteria: "La guía está revisada",
    blockTitle: "Guía", blockScope: ["docs/**"] });
}

/** El `next` que recibe una sesión: la decisión, con sus efectos aplicados al entregarla. */
async function deliver(root, sessionId, options = {}) {
  const { payload, effects } = await nextDecision({ project: root, sessionId, ...options });
  await applyNextEffects(root, effects);
  return payload;
}

const stop = (root, sessionId) => evaluateTurnEnd({ root, input: { hook_event_name: "Stop", session_id: sessionId, background_tasks: [] }, env: {} });
const finish = (root, unit) => updateWorkItem(root, unit, { status: "DONE" });

/**
 * EI1 (1.8.0): explorar se propone y no se impone. Hasta 1.7.5, en una instalación
 * nueva, el encargo recién creado quedaba oculto y el fin de turno empujaba a explorar.
 */
test("en una instalación nueva, lo que se pide va antes que explorar, y al terminarlo el turno acaba", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  await setSessionPurpose({ project: root, sessionId, purpose: "work", env: {} });
  const empty = await deliver(root, sessionId);
  assert.match(empty.next.command, /^nilo work:add --from PATH --session-id /, "sin trabajo, el paso es el pedido");
  assert.ok(empty.next.alternatives.includes(`nilo explore --session-id ${sessionId}`), "explorar está a mano");
  assert.equal(empty.exploration_offer, undefined, "sin haber hecho nada todavía, no se propone");

  const asked = await otherUnit(root, sessionId);
  const working = await deliver(root, sessionId);
  assert.equal(working.active.unit_id, asked.id, "el encargo es lo que toca");
  assert.equal(working.exploration_offer, undefined);
  const pushed = await stop(root, sessionId);
  assert.equal(pushed.decision, "block");
  assert.doesNotMatch(pushed.reason, /nilo explore/, "el fin de turno empuja lo pedido, no la exploración");

  await finish(root, asked.id);
  assert.deepEqual(await stop(root, sessionId), {}, "hecho el encargo, el turno acaba");
});

test("la exploración se propone una vez a la sesión del propietario al terminar el primer trabajo", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  await finish(root, (await otherUnit(root, sessionId)).id);
  assert.equal((await nextAction({ project: root, sessionId, agentId: "dev-1" })).exploration_offer, undefined, "a un subagente no");
  assert.ok((await nextAction({ project: root, sessionId })).exploration_offer, "leer no la consume");
  const offered = await deliver(root, sessionId);
  assert.equal(offered.exploration_offer.commands.now, `nilo explore --session-id ${sessionId}`);
  assert.match(offered.exploration_offer.without, /sabiendo menos/, "dice lo que se pierde sin ella");
  assert.deepEqual(technicalFragments(offered.exploration_offer.question), [], "en palabras de todos los días");
  assert.match(offered.next.command, /^nilo work:add /, "va junto al paso, sin sustituirlo");
  assert.ok(JSON.stringify(compactNext(offered)).includes("explore:offer --decline"), "llega en la compacta");
  assert.equal((await deliver(root, sessionId)).exploration_offer, undefined, "una sola vez");
});

test("un «no» no se vuelve a preguntar; «más adelante» y el silencio se recuerdan una vez por cada plan grande", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const reason = async (work) => explorationOfferReason(await explorationGate(root), { finished: false, largePlans: [], ...work });
  assert.equal(await reason({}), null);
  assert.equal(await reason({ finished: true }), "work");
  assert.equal(await reason({ largePlans: ["pagos"] }), "plan:pagos", "también antes de haber terminado nada");
  await recordExplorationOffered(root, "work");
  assert.equal(await reason({ finished: true }), null);
  assert.equal(await reason({ finished: true, largePlans: ["pagos"] }), "plan:pagos");
  await recordExplorationOffered(root, "plan:pagos");
  assert.equal(await reason({ largePlans: ["pagos"] }), null, "una vez por plan");
  await answerExplorationOffer({ project: root, answer: "later", env: {} });
  assert.equal(await reason({ finished: true, largePlans: ["pagos", "envios"] }), "plan:envios");
  await answerExplorationOffer({ project: root, answer: "declined", env: {} });
  assert.equal(await reason({ finished: true, largePlans: ["otro"] }), null);
  assert.ok(!(await nextAction({ project: root, sessionId })).next.alternatives.some((command) => command.startsWith("nilo explore")), "ni como alternativa");
  await assert.rejects(answerExplorationOffer({ project: root, answer: null, env: {} }), /EXPLORE-OFFER-ANSWER/);
  await assert.rejects(answerExplorationOffer({ project: root, answer: "later", env: { [UNATTENDED_ENV]: "u-1" } }), /desatendida/i, "sin él delante no se contesta por él");
  assert.equal((await startExploration({ project: root, sessionId })).initiative, EXPLORATION_INITIATIVE, "si cambia de idea, se explora");
});

test("una exploración ya empezada continúa y no retiene el resto del trabajo", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const opened = await startExploration({ project: root, sessionId });
  const exploring = await nextAction({ project: root, sessionId });
  assert.ok(opened.explorers.some(({ unit }) => unit === exploring.active?.unit_id), "sus units son trabajo");
  assert.equal(exploring.exploration_offer, undefined, "lo que ya se hace no se propone");
  const other = await otherUnit(root, sessionId);
  const waiting = (await nextAction({ project: root, sessionId })).waits ?? [];
  assert.ok(!waiting.some((entry) => entry.unit === other.id), "el resto del trabajo no espera al informe");
  await writeExplorationReport({ project: root });
  const after = await nextAction({ project: root, sessionId });
  assert.deepEqual(after.exploration.report, { file: "EXPLORACION.md" });
});

test("init dice que explorar es opcional y no la deja como obligación", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-explorar-init-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const output = execFileSync(process.execPath, [CLI, "init", "--project", parent, "--scm", "none"], { encoding: "utf8" });
  assert.match(output, /EXPLORACIÓN: opcional/);
  assert.equal(JSON.parse(await readFile(join(parent, ".Nilo", "config.json"), "utf8")).exploration, undefined);
});

/** EI2 (1.8.0): sin código ni servicios declarados no hay infraestructura del proyecto que mirar. */
test("una carpeta sin código no abre el explorador de infraestructura, y el informe lo dice", async (t) => {
  const { root, sessionId } = await exploringProject(t, { code: false });
  await writeFile(join(root, "IDEAS.md"), "# Lo que quiero hacer\n", "utf8");
  const opened = await startExploration({ project: root, sessionId });
  assert.deepEqual(opened.explorers.map((entry) => entry.group), EXPLORATION_GROUP_IDS.filter((group) => group !== "infraestructura"));
  assert.deepEqual(opened.skipped.map((entry) => entry.group), ["infraestructura"]);
  await writeExplorationReport({ project: root });
  assert.match(await readFile(join(root, "EXPLORACION.md"), "utf8"), /## Lo no verificado\n\n- \*\*Infraestructura.*\*\*: no se miró, porque la carpeta no tiene todavía código/);
  // Una definición de servicio basta para mirar qué corre.
  await writeFile(join(root, "compose.yml"), "services: {}\n", "utf8");
  assert.deepEqual(skippedGroups(root), []);
});
