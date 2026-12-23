import test from "node:test";
import assert from "node:assert/strict";
import { projectIdentity } from "#autonomy/identity";
import { hubSync, readHubFile, writeHubFile } from "#hub/hub";
import { initHub, joinHub } from "#hub/commands";
import { deliverPart, readPartRecord, requestPath, shareInitiative, takeMailbox } from "#hub/shares";
import { publishHub } from "#hub/commands";
import { publishHubContract } from "#hub/contracts";
import { hubReport } from "#hub/report";
import { declareQuestions } from "#work/human-gate";
import { nextAction } from "#work/next";
import { dependencyStatus } from "#work/dependency-graph";
import { recordProviderEnding } from "#agents/external-providers";
import { execFileSync } from "node:child_process";
import { installAutonomy } from "#autonomy/autonomy";
import { activateAutonomy } from "#autonomy/activation";
import { runWake } from "#autonomy/wake";
import { listWorkItems } from "#work/work-items";
import { mkdir, writeFile } from "node:fs/promises";
import { accountEnvironmentPath, machinePaths } from "#autonomy/machine";
import { join } from "node:path";
import { initRepository } from "./support/git-repo.mjs";
import { addAuthorizedWorkItem, asExistingInstallation, planningSession } from "./support/planning.mjs";
import { twoMachines } from "./support/hub.mjs";
import { provenInstall } from "./support/autonomy.mjs";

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
  await installAutonomy({ prove: provenInstall, project: root, type: "server", account, env: { ...env, USER: "nilo-test" }, platform: "linux", home: join(data.directory, "home"), run: () => ({ code: 0, stdout: "", stderr: "" }) });
  // Una cuenta con nombre trabaja con lo que trae su fichero (MC2, 1.7.3).
  await mkdir(machinePaths(env).accounts, { recursive: true });
  await writeFile(accountEnvironmentPath(account, env), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso\n");
  const launches = [];
  const wake = () => runWake({ env, now: () => new Date("2026-11-22T12:00:00.000Z"), probe: () => ({ idle_minutes: 60, on_ac: true }),
    launch: async (request) => { launches.push(request); return { session_id: `unattended-${launches.length}` }; } });
  return { launches, wake, activate: (initiative) => activateAutonomy({ project: root, initiatives: [initiative], env }) };
}

test("de punta a punta: el wake de B toma el encargo, crea su initiative ligada y la trabaja con su propia cuenta; A nunca lanza nada para la parte de B (S2)", async (t) => {
  const data = await sharedFixture(t);
  const a = await awake(data, data.a, data.projectA, "claude:cuenta-a");
  const b = await awake(data, data.b, data.projectB, "claude:cuenta-b");
  const shared = await data.share();
  const received = await takeMailbox({ env: data.b, now: new Date("2026-11-22T12:00:00.000Z") });
  assert.deepEqual(received.taken.map((entry) => [entry.share, entry.initiative]), [[shared.share_id, "parte-inventario-equipos"]]);
  await b.activate("parte-inventario-equipos");
  await a.activate("inventario-equipos");
  await b.wake();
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

/** `next` y la validación de `depends_on` leen el hub de la máquina del proceso: aquí, la que se pida. */
async function asMachine(env, operation) {
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME;
  try { return await operation(); } finally { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; }
}

test("la entrega: las units de A quedan listas sólo con la parte entregada, y mientras tanto next dice en qué está B, con su pausa y su until (S3)", async (t) => {
  const data = await sharedFixture(t);
  const b = await awake(data, data.b, data.projectB, "claude:cuenta-b");
  await asExistingInstallation(data.projectA);
  const shared = await data.share();
  const waiting = await asMachine(data.a, () => addAuthorizedWorkItem({ project: data.projectA, ...coordinatorUnit("inventario-equipos", "pintar el inventario que entrega Tactical"),
    dependsOn: [shared.dependency] }));
  await asMachine(data.a, () => assert.rejects(addAuthorizedWorkItem({ project: data.projectA, ...coordinatorUnit("inventario-equipos", "una parte que no existe"),
    dependsOn: [`part:${data.pidA}.otra/${data.pidB}`] }), /no es un encargo del hub/));
  const nextA = () => asMachine(data.a, async () => { await hubSync({ env: data.a }); return nextAction({ project: data.projectA }); });
  const partOf = (payload) => payload.shared_parts?.find((entry) => entry.ref === shared.dependency);

  // Antes de que B despierte: sin despertar.
  let payload = await nextA();
  assert.equal(partOf(payload).state, "requested");
  assert.match(partOf(payload).why, /sin despertar: aún no tomó el encargo/);
  assert.deepEqual(partOf(payload).units, [waiting.id]);
  assert.notEqual(payload.active?.unit_id, waiting.id, "la unit que espera la parte no se elige");

  // B toma el encargo y trabaja: A lo ve.
  await takeMailbox({ env: data.b, now: new Date("2026-11-22T12:00:00.000Z") });
  await b.activate("parte-inventario-equipos");
  await b.wake();
  payload = await nextA();
  assert.equal(partOf(payload).state, "working");
  assert.match(partOf(payload).why, /trabajando en su parte \(según publicó el /);

  // La cuenta de B se agota: A ve la pausa con su until.
  await recordProviderEnding(data.projectB, { run_id: "una-abc123-0a1b2c", provider: "claude", account: "cuenta-b", status: "EXHAUSTED", resets_at: "2026-11-22T18:00:00.000Z" },
    { now: Date.parse("2026-11-22T12:30:00.000Z") });
  await publishHub({ env: data.b, now: new Date("2026-11-22T12:40:00.000Z") });
  payload = await nextA();
  assert.deepEqual([partOf(payload).state, partOf(payload).until], ["paused", "2026-11-22T18:00:00.000Z"]);
  assert.match(partOf(payload).why, /en pausa hasta 2026-11-22T18:00:00.000Z/);

  // B entrega: sin el contrato esperado publicado no puede; con él, la unit de A queda lista.
  const sessionB = await planningSession(data.projectB);
  await assert.rejects(deliverPart({ project: data.projectB, share: shared.share_id, sessionId: sessionB, env: data.b }), /PART-CONTRACT-MISSING/);
  const gitB = (...args) => execFileSync("git", args, { cwd: data.projectB, encoding: "utf8" });
  gitB("add", "-A"); gitB("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "tactical");
  const contract = await publishHubContract({ project: data.projectB, id: "INVENTARIO", document: { operation: "GET /inventario" }, env: data.b });
  const delivered = await deliverPart({ project: data.projectB, share: shared.share_id, sessionId: sessionB, env: data.b });
  assert.equal(delivered.contract.contract_sha256, contract.contract_sha256);
  payload = await nextA();
  assert.equal(partOf(payload), undefined, "una parte entregada ya no espera");
  assert.equal((await asMachine(data.a, () => dependencyStatus(data.projectA, shared.dependency))).satisfied, true);
});

test("una pregunta pendiente en B aparece en el parte que se pide desde A, con dónde se responde (S4)", async (t) => {
  const data = await sharedFixture(t);
  const sessionB = await planningSession(data.projectB);
  await asExistingInstallation(data.projectB);
  await addAuthorizedWorkItem({ project: data.projectB, ...coordinatorUnit("agentes-tactical", "documentar los agentes") });
  await declareQuestions({ project: data.projectB, initiative: "agentes-tactical", sessionId: sessionB,
    questions: [{ header: "Ventana", question: "¿Se puede reiniciar el servicio de TacticalRMM esta noche?", options: [{ label: "Sí", description: "esta noche" }, { label: "No", description: "otro día" }] }] });
  await publishHub({ env: data.b });

  const report = await hubReport({ env: data.a });
  assert.equal(report.pending, 1);
  const [entry] = report.human_gate;
  assert.equal(entry.machine, data.idB);
  assert.equal(entry.project_id, data.pidB);
  assert.equal(entry.initiatives[0].questions[0].question, "¿Se puede reiniciar el servicio de TacticalRMM esta noche?");
  assert.match(entry.answer, new RegExp(`en la máquina ${data.idB}`));
  assert.deepEqual(report.machines.map((machine) => machine.machine_id).sort(), [data.idA, data.idB].sort());
  assert.ok(report.machines.find((machine) => machine.machine_id === data.idB).report.some((project) => project.project_id === data.pidB), "el parte de B viaja en su ficha");
});
