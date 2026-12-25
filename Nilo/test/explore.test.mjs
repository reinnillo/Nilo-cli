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
import { addWorkItem, getWorkItem } from "#work/work-items";
import { writeExplorationReport } from "#knowledge/exploration-report";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { readInitiativeTree } from "#work/unit-placement";
import { writeDecision } from "#work/reservations";
import { readGuide } from "#agents/guides";
import { DIMENSIONS, DIMENSION_IDS, EXPLORATION_GROUPS, EXPLORATION_GROUP_IDS } from "#knowledge/findings-ledger";
import { startExploration } from "#knowledge/explore";
import { EXPLORATION_INITIATIVE } from "#knowledge/exploration-gate";
import { readRuns } from "#knowledge/exploration-runs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-explorar-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function exploringProject(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-explorar-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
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

/**
 * F1 (18.0.0): en una instalación nueva la exploración es obligatoria; con el
 * informe, su limpieza pendiente no retiene el resto del trabajo.
 */
test("tras init, next sólo ofrece explorar hasta que haya informe, y con el informe vuelve el resto del trabajo", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const other = await otherUnit(root, sessionId);
  const before = await nextAction({ project: root, sessionId });
  assert.equal(before.next.command, `nilo explore --session-id ${sessionId}`, "lo primero es explorar");
  assert.equal(before.next.guide, "explore");
  assert.equal(before.active, null, "el resto del trabajo no se ofrece");
  assert.equal(before.exploration.required, true);

  const opened = await startExploration({ project: root, sessionId });
  const exploring = await nextAction({ project: root, sessionId });
  assert.ok(opened.explorers.some(({ unit }) => unit === exploring.active?.unit_id), "sólo se trabaja la exploración");
  assert.ok(!(exploring.launch?.units ?? []).some((entry) => entry.unit === other.id));

  await writeExplorationReport({ project: root });
  const after = await nextAction({ project: root, sessionId });
  assert.equal(after.exploration?.required, undefined, "con el informe deja de ser obligatoria");
  assert.deepEqual(after.exploration.report, { file: "EXPLORACION.md" });
  const offered = new Set([after.active?.unit_id, ...(after.launch?.units ?? []).map((entry) => entry.unit)]);
  assert.ok(offered.has(other.id) || [...offered].some((unit) => opened.explorers.some((entry) => entry.unit === unit)), "el trabajo vuelve al orden del árbol");
  const order = await nextAction({ project: root, sessionId });
  assert.ok(order.open_units >= opened.explorers.length + 2, "la exploración pendiente sigue en el plan, sin retener nada");
});

test("en una instalación existente la exploración se propone sin bloquear, e init dice que está pendiente", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const config = join(root, ".Nilo", "config.json");
  const { exploration: _exploration, ...existing } = JSON.parse(await readFile(config, "utf8"));
  await writeFile(config, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  const idle = await nextAction({ project: root, sessionId });
  assert.match(idle.next.command, /^nilo work:add --from PATH --session-id /, "el paso sigue siendo el pedido");
  assert.ok(idle.next.alternatives.includes(`nilo explore --session-id ${sessionId}`));
  assert.equal(idle.exploration.proposed, "nilo explore");
  const other = await otherUnit(root, sessionId);
  assert.equal((await nextAction({ project: root, sessionId })).active.unit_id, other.id, "no bloquea lo que está en curso");

  const parent = await mkdtemp(join(tmpdir(), "nilo-explorar-init-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const output = execFileSync(process.execPath, [CLI, "init", "--project", parent, "--scm", "none"], { encoding: "utf8" });
  assert.match(output, /EXPLORACIÓN: pendiente; next sólo ofrece explorar hasta que haya informe \(nilo explore/);
  assert.equal(JSON.parse(await readFile(join(parent, ".Nilo", "config.json"), "utf8")).exploration.mandatory, true);
});
