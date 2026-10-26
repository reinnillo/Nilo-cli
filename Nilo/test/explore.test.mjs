import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { bindClaim, claimWorkItem } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { readInitiativeTree } from "#work/unit-placement";
import { writeDecision } from "#work/reservations";
import { readGuide } from "#agents/guides";
import { DIMENSIONS, DIMENSION_IDS } from "#knowledge/findings-ledger";
import { EXPLORATION_INITIATIVE, startExploration } from "#knowledge/explore";
import { readRuns } from "#knowledge/exploration-runs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-explorar-${process.pid}`);

export async function exploringProject(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-explorar-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Explorar", scm: "none" }));
  const root = await resolveProject(created);
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true });
  return { root, sessionId: session.session_id };
}

/**
 * `nilo explore` (E2, 18.0.0): una initiative con un explorador por dimensión en
 * un mismo bloque, cada uno con sus categorías y sus sondas, y la unit que clasifica.
 */
test("explore abre la initiative con una unit report por dimensión en paralelo y la de planeacion que clasifica", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const opened = await startExploration({ project: root, sessionId });
  assert.equal(opened.initiative, EXPLORATION_INITIATIVE);
  assert.deepEqual(opened.explorers.map((entry) => entry.dimension), DIMENSION_IDS);
  const { tree } = await readInitiativeTree(root, EXPLORATION_INITIATIVE);
  assert.deepEqual(tree.phases.map((phase) => phase.kind), ["exploracion", "planeacion"]);
  const [exploring, planning] = tree.phases;
  assert.equal(exploring.blocks.length, 1, "los exploradores van en un bloque, para lanzarse a la vez");
  assert.equal(exploring.blocks[0].units.length, DIMENSION_IDS.length);
  assert.deepEqual(planning.blocks[0].units.map((unit) => unit.work_item_id), [opened.planning_unit]);
  for (const { unit, dimension } of opened.explorers) {
    const { item } = await getWorkItem(root, unit);
    assert.deepEqual({ kind: item.kind, deliverable: item.deliverable, role: item.assigned_role, write: item.write_set },
      { kind: "general", deliverable: "report", role: "planner", write: [".Nilo/exploration"] });
    const contract = item.acceptance.join("\n");
    for (const category of DIMENSIONS[dimension].categories) assert.match(contract, new RegExp(category), `${dimension} declara ${category}`);
    for (const probe of DIMENSIONS[dimension].probes) assert.match(contract, new RegExp(`\\b${probe}\\b`), `${dimension} nombra la sonda ${probe}`);
    assert.match(contract, /Sólo lectura: no escribe fuera de \.Nilo\//);
    assert.equal(item.created_by.session_id, sessionId, "la abre el orchestrator con su sesión");
  }
  const [run] = await readRuns(root);
  assert.deepEqual({ id: run.id, planning: run.planning_unit, dimensions: Object.values(run.units) }, { id: "R-001", planning: opened.planning_unit, dimensions: DIMENSION_IDS });
  await assert.rejects(startExploration({ project: root, sessionId }), /EXPLORE-OPEN/, "una corrida a la vez");
  await assert.rejects(startExploration({ project: root, sessionId: "no-existe" }), /PLANNING-AUTHORITY-SESSION-REQUIRED|EXPLORE-OPEN/);
  assert.match((await readGuide({ project: root, topic: "explore" })).content, /La verdad es lo que corre/);
});

test("el gate de escritura no deja a un explorador escribir fuera de .Nilo/, y a quien no explora no se lo cambia", async (t) => {
  const { root, sessionId } = await exploringProject(t);
  const opened = await startExploration({ project: root, sessionId });
  const explorer = opened.explorers[0].unit;
  const claim = await claimWorkItem({ project: root, id: explorer, owner: "explorador-a", role: "planner" });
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
