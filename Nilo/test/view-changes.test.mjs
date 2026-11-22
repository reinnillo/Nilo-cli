import test from "node:test";
import assert from "node:assert/strict";
import { CHANGE_ENTITIES, workChanges } from "#view/changes";

/**
 * Los cambios de estado del trabajo entre dos modelos de la vista (E1, 22.2.0):
 * por cada entidad, aparecer, cambiar un campo de estado y dejar de estar; sin
 * cambios, nada.
 */

function model({ unit = "IN_PROGRESS", run = { state: "DEVELOPING", round: 1 }, block = "IN_PROGRESS", audit = null, delegation = "DISPATCHED",
  external = "RUNNING", question = true, agent = { stale: false }, deploy = null, extraUnit = false } = {}) {
  const units = [{ ref: "ini/U-1", title: "Unidad uno", status: unit, code_run: run }];
  if (extraUnit) units.push({ ref: "ini/U-2", title: "Unidad dos", status: "READY", code_run: null });
  return {
    work: { initiatives: [{ id: "ini", title: "Iniciativa", status: "ACTIVE", phases: [{ id: "F1", title: "Fase", status: "ACTIVE",
      blocks: [{ ref: "ini/B1", title: "Bloque", status: block, audit: audit ? { verdict: audit } : null, units }] }] }] },
    agents: { delegations: delegation ? [{ id: "D-1", role: "developer", unit: "ini/U-1", status: delegation }] : [],
      external_runs: external ? [{ run: "ext-1", provider: "codex", unit: "ini/U-1", status: external }] : [] },
    gate: { initiatives: question ? [{ initiative_id: "ini", questions: [{ id: "Q-1", header: "¿Publicar?" }] }] : [] },
    now: { live: agent ? [{ session_id: "s", agent_id: "a-1", role: "developer", ...agent }] : [] },
    deploy: { last: deploy ? { status: deploy } : null },
  };
}

test("sin cambios no hay nada que avisar, ni con un modelo vacío", () => {
  assert.deepEqual(workChanges(model(), model()), []);
  assert.deepEqual(workChanges({}, {}), []);
  assert.deepEqual(workChanges(null, null), []);
});

test("cada entidad dice de qué estado pasó a cuál", () => {
  const before = model();
  const after = model({ unit: "DONE", run: { state: "COMPLETED", round: 2 }, block: "DONE", audit: "PASS", delegation: "COMPLETED", external: "EXHAUSTED",
    agent: { stale: true }, deploy: "PASSED" });
  const changes = workChanges(before, after);
  const of = (entity, field) => changes.find((change) => change.entity === entity && change.field === field);
  assert.deepEqual(of("unit", "status"), { entity: "unit", id: "ini/U-1", label: "Unidad uno", field: "status", from: "IN_PROGRESS", to: "DONE" });
  assert.deepEqual([of("code_run", "state").from, of("code_run", "state").to], ["DEVELOPING", "COMPLETED"]);
  assert.deepEqual([of("code_run", "round").from, of("code_run", "round").to], [1, 2]);
  assert.deepEqual([of("block", "status").to, of("block", "audit").from, of("block", "audit").to], ["DONE", null, "PASS"]);
  assert.equal(of("delegation", "status").to, "COMPLETED");
  assert.equal(of("external_run", "status").to, "EXHAUSTED");
  assert.deepEqual([of("subagent", "state").from, of("subagent", "state").to], ["LIVE", "STALE"]);
  assert.deepEqual([of("deploy", "status").from, of("deploy", "status").to], [null, "PASSED"]);
  assert.ok(changes.every((change) => CHANGE_ENTITIES.includes(change.entity)));
  assert.deepEqual([...new Set(changes.map((change) => change.entity))], CHANGE_ENTITIES.filter((entity) => changes.some((change) => change.entity === entity)),
    "en el orden de las entidades");
});

test("lo que aparece llega con from null y lo que deja de estar con to null", () => {
  const changes = workChanges(model({ question: false, delegation: null, agent: null }), model({ extraUnit: true }));
  const appeared = changes.filter((change) => change.from === null).map((change) => `${change.entity}:${change.id}`);
  assert.deepEqual(appeared.sort(), ["delegation:D-1", "question:ini/Q-1", "subagent:s/a-1", "unit:ini/U-2"]);

  const gone = workChanges(model(), model({ question: false, agent: null, external: null }));
  assert.deepEqual(gone.map((change) => [change.entity, change.from, change.to]),
    [["external_run", "RUNNING", null], ["question", "OPEN", null], ["subagent", "LIVE", null]]);
});
