import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installAutonomy } from "#autonomy/autonomy";
import { machinePaths } from "#autonomy/machine";
import { projectIdentity } from "#autonomy/identity";
import { writeWakeRecord } from "#autonomy/wake-records";
import { runProbe } from "#knowledge/probes";
import { hubPaths, readHubFile, sensitiveContent } from "#hub/hub";
import { initHub, joinHub, publishHub, wakeHub } from "#hub/commands";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { twoMachines } from "./support/hub.mjs";
import { provenInstall } from "./support/autonomy.mjs";

const run = () => ({ code: 0, stdout: "", stderr: "" });

test("las fichas reflejan el estado de la máquina y del proyecto: una initiative nueva, un despertar, el inventario local, y sin secretos (H2)", async (t) => {
  const data = await twoMachines(t, { projects: true });
  await writeFile(join(data.projectA, "go.mod"), "module itresolve\n");
  await installAutonomy({ prove: provenInstall, project: data.projectA, type: "server", account: "claude:cuenta-a", env: { ...data.a, USER: "nilo-test" }, platform: "linux", home: data.directory, run });
  // El token de la cuenta vive en su fichero de la máquina: el hub nunca lo ve.
  await mkdir(machinePaths(data.a).accounts, { recursive: true });
  await writeFile(join(machinePaths(data.a).accounts, "claude@cuenta-a.env"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-secreto-de-la-cuenta-a\n");
  await initHub({ remote: data.remote, project: data.projectA, env: data.a });
  const { project_id: projectId } = await projectIdentity(data.projectA);

  const project = await readHubFile(data.a, `projects/${projectId}/card.json`);
  assert.equal(project.machine, data.idA, "la casa del proyecto es la máquina que lo publica");
  assert.equal(project.purpose, "Mesa de ayuda de ITResolve: tickets, clientes y técnicos.");
  assert.deepEqual(project.stack, [{ ecosystem: "go", directory: "." }]);
  assert.deepEqual(project.initiatives, []);
  const machine = await readHubFile(data.a, `nodes/${data.idA}/card.json`);
  assert.equal(machine.type, "server");
  assert.deepEqual(machine.accounts, ["claude:cuenta-a"]);
  assert.deepEqual(machine.projects, [{ project_id: projectId, name: "ITResolve" }]);
  assert.equal(machine.last_wake_at, null);

  // Una initiative nueva, una sonda local y un despertar: la siguiente sincronización los publica.
  await addAuthorizedWorkItem({ project: data.projectA, initiativeId: "pagos-en-linea", goal: "Objetivo verificable: cobrar en línea", kind: "general",
    assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
    phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });
  await runProbe({ project: data.projectA, type: "ports", platform: "linux",
    executor: async () => ({ code: 0, stdout: "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 4096 0.0.0.0:443 0.0.0.0:* users:((\"nginx\",pid=1,fd=6))\n", stderr: "" }) });
  await writeWakeRecord(data.a, { schema_version: "1.0.0", wake_id: "wake-abc-123456", at: "2026-11-21T10:37:12.000Z", outcome: "launched", reason: null, why: null,
    projects: [{ root: data.projectA, outcome: "launched", motive: "work" }] });
  const woke = await wakeHub({ env: data.a, now: new Date("2026-11-21T10:40:00Z") });
  assert.equal(woke.status, "synced");
  const after = await readHubFile(data.a, `projects/${projectId}/card.json`);
  assert.deepEqual(after.initiatives.map((entry) => entry.id), ["pagos-en-linea"]);
  const card = await readHubFile(data.a, `nodes/${data.idA}/card.json`);
  assert.equal(card.last_wake_at, "2026-11-21T10:00:00Z", "a la hora: una máquina despierta no deja un commit por tick");
  assert.deepEqual(card.last_launch, { at: "2026-11-21T10:37:12.000Z", outcome: "launched" });
  assert.ok(card.inventory.some((entry) => entry.type === "ports" && entry.summary), "la sonda local con su resumen redactado");

  // Ninguna ficha lleva un secreto: ni el token de la cuenta ni nada con su forma.
  for (const path of [`nodes/${data.idA}/card.json`, `projects/${projectId}/card.json`]) {
    const text = await readFile(join(hubPaths(data.a).clone, path), "utf8");
    assert.equal(text.includes("sk-ant-oat01"), false, path);
    assert.equal(sensitiveContent(text), false, path);
  }

  // La otra máquina lee las fichas de A, publica las suyas, y la de un proyecto ajeno no la toca.
  await joinHub({ remote: data.remote, project: data.projectB, env: data.b });
  assert.equal((await readHubFile(data.b, `projects/${projectId}/card.json`)).machine, data.idA);
  const { project_id: projectB } = await projectIdentity(data.projectB);
  assert.equal((await readHubFile(data.b, `projects/${projectB}/card.json`)).machine, data.idB);
  // Aunque B lo tenga en su lista (otro clon del mismo repo), la ficha sigue siendo de su casa.
  await publishHub({ project: data.projectA, env: data.b });
  assert.equal((await readHubFile(data.b, `projects/${projectId}/card.json`)).machine, data.idA);
  assert.deepEqual((await readHubFile(data.b, `projects/${projectId}/card.json`)).initiatives.map((entry) => entry.id), ["pagos-en-linea"]);
});
