import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { autonomyHook } from "#agents/relay";
import { liveLeases } from "#agents/relay-state";
import { sessionPurpose, setSessionPurpose } from "#agents/session-purpose";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * SC1: una sesión de trabajo se acota a unas initiatives concretas sin tocar el
 * proyecto. Hasta 1.4.x la única forma era agrupar las demás en un frente y
 * pausarlo, que las paraba para todas las sesiones.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-alcance-${process.pid}`);

const ESTATE = "inmuebles-fichas";
const FINANCE = "nominas-cierre";
const unit = (initiativeId, goal, stream) => ({ initiativeId, stream, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator",
  risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
  phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-alcance-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Alcance" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, ...unit(ESTATE, "fichas de inmuebles", { id: "real-estate", title: "Real Estate" }) });
  await addAuthorizedWorkItem({ project: root, ...unit(FINANCE, "cierre contable", { id: "finance", title: "Finance" }) });
  return root;
}

const open = (root, sessionId) => sessionHook({ project: root, host: "claude", env: {}, input: { hook_event_name: "SessionStart", session_id: sessionId, source: "startup" } });
const stop = (root, sessionId) => autonomyHook({ project: root, env: {}, input: { hook_event_name: "Stop", session_id: sessionId, stop_hook_active: false } });

test("SC1: con --initiatives, next y el Stop sólo dan pasos de esas initiatives; otra sesión y el proyecto no cambian", async (t) => {
  const root = await fixture(t);
  for (const session of ["S-LIBRE", "S-ACOTADA"]) await open(root, session);
  await setSessionPurpose({ project: root, sessionId: "S-LIBRE", purpose: "work", env: {} });
  const libre = await nextAction({ project: root, sessionId: "S-LIBRE" });
  assert.equal(libre.active.initiative_id, ESTATE, "sin lista, la que va primero");

  const fijada = await setSessionPurpose({ project: root, sessionId: "S-ACOTADA", purpose: "work", initiatives: [FINANCE], env: {} });
  assert.deepEqual(fijada.initiatives, [FINANCE]);
  const acotada = await nextAction({ project: root, sessionId: "S-ACOTADA" });
  assert.equal(acotada.active.initiative_id, FINANCE);
  const turno = await stop(root, "S-ACOTADA");
  assert.equal(turno.decision, "block", "el Stop la hace seguir con su initiative");
  assert.deepEqual(Object.entries(await liveLeases(root)).filter(([, lease]) => lease.holder === "S-ACOTADA").map(([id]) => id), [FINANCE]);
  // Sin pausar nada: la otra sesión sigue viendo la primera.
  assert.equal((await nextAction({ project: root, sessionId: "S-LIBRE" })).active.initiative_id, ESTATE);

  // Volver a fijar el propósito sin lista la quita.
  await setSessionPurpose({ project: root, sessionId: "S-ACOTADA", purpose: "work", env: {} });
  assert.equal((await sessionPurpose(root, "S-ACOTADA")).initiatives, null);
});

test("SC1: --initiatives no va con --stream ni con consult, y sólo admite initiatives vivas", async (t) => {
  const root = await fixture(t);
  await open(root, "S-X");
  await assert.rejects(setSessionPurpose({ project: root, sessionId: "S-X", purpose: "work", stream: "finance", initiatives: [FINANCE], env: {} }), /SESSION-PURPOSE-INVALID.*excluyentes/);
  await assert.rejects(setSessionPurpose({ project: root, sessionId: "S-X", purpose: "consult", initiatives: [FINANCE], env: {} }), /SESSION-PURPOSE-INVALID/);
  await assert.rejects(setSessionPurpose({ project: root, sessionId: "S-X", purpose: "work", initiatives: ["no-existe"], env: {} }), /SESSION-PURPOSE-INITIATIVES.*no-existe/);
});

test("SC1: el esquema de la sesión declara la lista que guarda session:purpose --initiatives", async () => {
  // La sesión no admite claves de más: lo que escribe --initiatives tiene que estar declarado.
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/agent-session.schema.json", import.meta.url), "utf8"));
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.initiatives.type, "array");
});
