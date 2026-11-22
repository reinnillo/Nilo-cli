import test from "node:test";
import assert from "node:assert/strict";
import { projectIdentity } from "#autonomy/identity";
import { hubSync, readHubFile, writeHubFile } from "#hub/hub";
import { initHub, joinHub } from "#hub/commands";
import { readPartRecord, requestPath, shareInitiative } from "#hub/shares";
import { installAutonomy } from "#autonomy/autonomy";
import { machinePaths } from "#autonomy/machine";
import { runWake } from "#autonomy/wake";
import { listWorkItems } from "#work/work-items";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initRepository } from "./support/git-repo.mjs";
import { addAuthorizedWorkItem, asExistingInstallation, planningSession } from "./support/planning.mjs";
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

/** Una máquina con su autonomía instalada y un periodo activo; `launches` registra lo que su wake lanza (la CLI del host nunca arranca). */
async function awake(data, env, root, account) {
  await asExistingInstallation(root);
  initRepository(root);
  await installAutonomy({ project: root, type: "server", account, env, platform: "linux", home: join(data.directory, "home"), run: () => ({ code: 0, stdout: "", stderr: "" }) });
  await writeFile(machinePaths(env).window, JSON.stringify({ schema_version: "1.0.0", starts_at: "2026-11-22T00:00:00.000Z", ends_at: "2026-11-23T00:00:00.000Z",
    zone: "UTC", set_by: "owner", set_at: "2026-11-22T00:00:00.000Z" }));
  const launches = [];
  const wake = () => runWake({ env, now: () => new Date("2026-11-22T12:00:00.000Z"), probe: () => ({ idle_minutes: 60, on_ac: true }),
    launch: async (request) => { launches.push(request); return { session_id: `unattended-${launches.length}` }; } });
  return { launches, wake };
}

test("de punta a punta: el wake de B toma el encargo, crea su initiative ligada y la trabaja con su propia cuenta; A nunca lanza nada para la parte de B (S2)", async (t) => {
  const data = await sharedFixture(t);
  const a = await awake(data, data.a, data.projectA, "claude:cuenta-a");
  const b = await awake(data, data.b, data.projectB, "claude:cuenta-b");
  const shared = await data.share();

  const tick = await b.wake();
  assert.equal(tick.hub.mailbox.status, "synced", JSON.stringify(tick.hub));
  assert.deepEqual(tick.hub.mailbox.taken.map((entry) => [entry.share, entry.initiative]), [[shared.share_id, "parte-inventario-equipos"]]);
  const record = await readPartRecord(data.projectB, shared.share_id);
  assert.deepEqual(record.origin, { hub: data.remote, share: shared.share_id, part: data.pidB });
  assert.equal(record.revision, 1);
  const [unit] = (await listWorkItems(data.projectB)).filter((item) => item.goal.includes(shared.share_id));
  assert.equal(unit.assigned_role, "orchestrator");
  assert.match(unit.goal, /Exponer el inventario de equipos de TacticalRMM/);
  assert.match(unit.acceptance.join("\n"), /hub:contract:publish --id INVENTARIO/);
  // B lanza su sesión con su cuenta, sobre su proyecto y la initiative de la parte.
  assert.equal(b.launches.length, 1);
  assert.equal(b.launches[0].root, data.projectB);
  assert.equal(b.launches[0].account, "claude:cuenta-b");
  assert.equal(b.launches[0].step.initiative, "parte-inventario-equipos");

  // Otro tick no vuelve a tomar el mismo encargo.
  assert.deepEqual((await b.wake()).hub.mailbox.taken, []);
  // El de A trabaja lo suyo: nunca abre una sesión en el proyecto de B ni con otra cuenta.
  await a.wake();
  assert.ok(a.launches.every((launch) => launch.root === data.projectA && launch.account === "claude:cuenta-a"));

  // Un encargo revisado se replanifica en la misma initiative.
  await data.share({ objective: "Exponer el inventario y el estado de cada agente de TacticalRMM" });
  const revised = await b.wake();
  assert.deepEqual(revised.hub.mailbox.taken.map((entry) => [entry.initiative, entry.revision]), [["parte-inventario-equipos", 2]]);
  assert.equal((await listWorkItems(data.projectB)).filter((item) => item.goal.includes(shared.share_id)).length, 2);
});
