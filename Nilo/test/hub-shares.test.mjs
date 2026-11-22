import test from "node:test";
import assert from "node:assert/strict";
import { projectIdentity } from "#autonomy/identity";
import { hubSync, readHubFile, writeHubFile } from "#hub/hub";
import { initHub, joinHub } from "#hub/commands";
import { requestPath, shareInitiative } from "#hub/shares";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";
import { twoMachines } from "./support/hub.mjs";

const coordinatorUnit = (initiativeId, goal) => ({ initiativeId, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'], phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });

/** A coordina desde ITResolve y B tiene Tactical: los dos en el hub. */
async function sharedFixture(t) {
  const data = await twoMachines(t, { projects: true });
  await addAuthorizedWorkItem({ project: data.projectA, ...coordinatorUnit("inventario-equipos", "mostrar el inventario de equipos") });
  data.sessionA = await planningSession(data.projectA);
  await initHub({ remote: data.remote, project: data.projectA, env: data.a });
  await joinHub({ remote: data.remote, project: data.projectB, env: data.b });
  data.pidA = (await projectIdentity(data.projectA)).project_id;
  data.pidB = (await projectIdentity(data.projectB)).project_id;
  data.share = (extra = {}) => shareInitiative({ project: data.projectA, initiative: "inventario-equipos", part: data.pidB, sessionId: data.sessionA, env: data.a,
    objective: "Exponer el inventario de equipos de TacticalRMM por una API interna", contract: "INVENTARIO", ...extra });
  return data;
}

test("el coordinador deja en el hub el encargo de cada parte, con su autor; otra máquina no puede escribirlo (S1)", async (t) => {
  const data = await sharedFixture(t);
  await assert.rejects(data.share({ sessionId: undefined }), /PLANNING-AUTHORITY-SESSION-REQUIRED/);
  await assert.rejects(data.share({ part: "no-existe-abcdef" }), /SHARE-PART-UNKNOWN/);
  await assert.rejects(data.share({ part: data.pidA }), /SHARE-PART-INVALID/);
  await assert.rejects(data.share({ initiative: "no-existe" }), /SHARE-INITIATIVE-UNKNOWN/);

  const shared = await data.share();
  assert.equal(shared.status, "requested");
  assert.equal(shared.share_id, `${data.pidA}.inventario-equipos`);
  assert.equal(shared.dependency, `part:${data.pidA}.inventario-equipos/${data.pidB}`);
  const request = await readHubFile(data.a, requestPath(shared.share_id, data.pidB));
  assert.equal(request.author, data.idA);
  assert.deepEqual(request.part, { project_id: data.pidB, machine: data.idB });
  assert.equal(request.expected_contract, "INVENTARIO");
  assert.equal((await data.share()).status, "unchanged", "repetirlo igual no es otro encargo");
  const again = await data.share({ objective: "Exponer el inventario y el estado de cada agente" });
  assert.deepEqual([again.status, again.revision], ["re-requested", 2]);

  // B lo ve, pero no lo puede escribir: el encargo es del coordinador.
  await hubSync({ env: data.b });
  assert.equal((await readHubFile(data.b, requestPath(shared.share_id, data.pidB))).revision, 2);
  await assert.rejects(writeHubFile(data.b, requestPath(shared.share_id, data.pidB), { objective: "otra cosa" }), /HUB-PATH-FOREIGN/);
});
