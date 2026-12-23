import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation } from "#agents/agents";
import { confirmDelegationLaunch } from "#agents/delegation-store";
import { syncAgentIntegration } from "#agents/hooks";
import { releaseLease, takeLease } from "#agents/relay-state";
import { setSessionPurpose } from "#agents/session-purpose";
import { claimWorkItem } from "#work/claims";
import { compactNext, nextAction } from "#work/next";
import { pauseStreams } from "#work/stream-pause";
import { readStreams } from "#work/stream-registry";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { startAgentSession } from "./support/simulated-delegation.mjs";

/**
 * Lo que puede ir a la vez (VF6, 1.7.0): con la initiative de la sesión sin nada
 * más que lanzar, `next` ofrece en `parallel` lo listo de las otras que puede
 * trabajar y que no se pisa con lo que está en marcha. Es una oferta: el paso de
 * la sesión no cambia.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-parallel-${process.pid}`);

const SESSION = "S-PARALELA";
const propia = (id) => `node --test test/${id.toLowerCase()}.test.mjs`;

async function codigo(root, id, initiativeId, writeSet, command = propia(id)) {
  return addAuthorizedWorkItem({ project: root, id, initiativeId, phaseTitle: "Construcción", phaseKind: "desarrollo", blockTitle: "Construcción", blockScope: ["src/**"],
    goal: `Unit ${id} que trabaja ${writeSet.join(", ")}`, kind: "code", risk: "medium", readSet: writeSet, writeSet, acceptance: ["La suite termina en verde"], tests: [command],
    executionProfile: { deterministic: true, ambiguity: "low", architecture_dependency: false, justification: "Una unit acotada con aceptación por comando" },
    assignedRole: "developer", codeUnit: { ...CODE_UNIT, id, scope: { ...CODE_UNIT.scope, read_paths: writeSet, write_paths: writeSet, max_files_changed: 10 },
      acceptance: { ...CODE_UNIT.acceptance, test_command: command } } });
}

/** UNIT-A de `inic-a` con su developer trabajando, y las units de otras initiatives que se pidan. */
async function enMarcha(t, otras, { purpose = null } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-parallel-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "En paralelo" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "p@e.invalid"); git("config", "user.name", "P"); git("add", "."); git("commit", "-m", "base");
  await codigo(root, "UNIT-A", "inic-a", ["src/a/**"], "node --test test/comun.test.mjs");
  for (const [id, initiative, writeSet, command] of otras) await codigo(root, id, initiative, writeSet, command);
  await startAgentSession({ project: root, provider: "claude", sessionId: SESSION });
  const delegation = await createDelegation({ project: root, sessionId: SESSION, id: "UNIT-A", role: "developer", agentId: "dev-a", objective: "Trabajar la unit A de la prueba" });
  await confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: SESSION, runtimeAgentId: "rt-a" });
  await claimWorkItem({ project: root, id: "UNIT-A", owner: "dev-a", role: "developer", ttlSeconds: 900 });
  if (purpose) await setSessionPurpose({ project: root, sessionId: SESSION, purpose: "work", initiatives: purpose, env: {} });
  return root;
}

const siguiente = (root) => nextAction({ project: root, sessionId: SESSION });
const ofrecidas = (payload) => (payload.parallel?.units ?? []).map((entry) => entry.unit);

test("VF6: con una lista autorizada y su primera initiative en marcha, next ofrece lo compatible de las demás sin cambiar el paso", async (t) => {
  const root = await enMarcha(t, [["UNIT-B", "inic-b", ["src/b/**"]], ["UNIT-C", "inic-c", ["src/c/**"]]], { purpose: ["inic-a", "inic-b"] });
  const payload = await siguiente(root);
  assert.equal(payload.active.unit_id, "UNIT-A", "el paso sigue siendo lo que está en marcha");
  assert.equal(payload.next.actor?.agent_id, "dev-a");
  assert.deepEqual(ofrecidas(payload), ["UNIT-B"], "UNIT-C no está en lo que se fijó para la sesión");
  const [offer] = payload.parallel.units;
  assert.equal(offer.initiative, "inic-b");
  assert.match(offer.command, new RegExp(`^nilo delegation:add --session-id ${SESSION} --id UNIT-B --role developer`));
  assert.deepEqual(compactNext(payload).parallel, payload.parallel, "llega también al agente");
  // Lanzada, deja de ofrecerse.
  await createDelegation({ project: root, sessionId: SESSION, id: "UNIT-B", role: "developer", agentId: "dev-b", objective: "Trabajar la unit B de la prueba" });
  assert.deepEqual(ofrecidas(await siguiente(root)), []);
});

test("VF6: no ofrece lo que comparte escritura o aceptación, ni con lo que está en marcha ni entre lo ofrecido", async (t) => {
  const root = await enMarcha(t, [["UNIT-PISA", "inic-b", ["src/a/x.mjs"]], ["UNIT-JUZGA", "inic-c", ["src/c/**"], "node --test test/comun.test.mjs"],
    ["UNIT-D", "inic-d", ["src/d/**"]], ["UNIT-E", "inic-e", ["src/d/e.mjs"]]], { purpose: ["inic-a", "inic-b", "inic-c", "inic-d", "inic-e"] });
  assert.deepEqual(ofrecidas(await siguiente(root)), ["UNIT-D"]);
});

test("VF6: no ofrece lo pausado, lo de otra sesión, ni nada fuera de lo que la sesión tiene fijado", async (t) => {
  const root = await enMarcha(t, [["UNIT-B", "inic-b", ["src/b/**"]], ["UNIT-C", "inic-c", ["src/c/**"]], ["UNIT-D", "inic-d", ["src/d/**"]]],
    { purpose: ["inic-a", "inic-b", "inic-c", "inic-d"] });
  assert.deepEqual(ofrecidas(await siguiente(root)), ["UNIT-B", "UNIT-C", "UNIT-D"]);
  const stream = (await readStreams(root)).streams.find((entry) => entry.id === "test-inic-b");
  await pauseStreams({ project: root, streams: stream.id, env: {} });
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-OTRA" });
  await releaseLease(root, { holder: SESSION });
  await takeLease(root, "S-OTRA", { initiative: "inic-c" });
  assert.deepEqual(ofrecidas(await siguiente(root)), ["UNIT-D"]);
  await setSessionPurpose({ project: root, sessionId: SESSION, purpose: "work", initiatives: ["inic-a"], env: {} });
  assert.equal((await siguiente(root)).parallel, undefined, "con su trabajo fijado en una, no se ofrece otra");
});

test("VF6: no pasa del tope de la admisión, y mientras quede algo en su initiative no ofrece lo de otra", async (t) => {
  const root = await enMarcha(t, [["UNIT-B", "inic-b", ["src/b/**"]], ["UNIT-C", "inic-c", ["src/c/**"]]], { purpose: ["inic-a", "inic-b", "inic-c"] });
  const path = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { claude: { subagents: 2 } } } }, null, 2)}\n`, "utf8");
  assert.deepEqual(ofrecidas(await siguiente(root)), ["UNIT-B"], "una viva y tope de dos: cabe una");
  const tree = JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", "inic-a", "initiative.json"), "utf8"));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-A2", initiativeId: "inic-a", phase: tree.phases[0].id, block: tree.phases[0].blocks[0].id, goal: "Unit UNIT-A2 que trabaja lo suyo", kind: "code", risk: "medium",
    readSet: ["src/a2/**"], writeSet: ["src/a2/**"], acceptance: ["La suite termina en verde"], tests: [propia("UNIT-A2")], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: "UNIT-A2", scope: { ...CODE_UNIT.scope, read_paths: ["src/a2/**"], write_paths: ["src/a2/**"], max_files_changed: 10 },
      acceptance: { ...CODE_UNIT.acceptance, test_command: propia("UNIT-A2") } } });
  const payload = await siguiente(root);
  assert.deepEqual(payload.launch.units.map((entry) => entry.unit), ["UNIT-A2"]);
  assert.equal(payload.parallel, undefined);
});
