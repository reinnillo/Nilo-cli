import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { machineIdentity } from "#autonomy/identity";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { hubInit, hubJoin, hubPaths, hubSync, readHubFile, sensitiveContent, writeHubFile } from "#hub/hub";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Dos máquinas simuladas (dos NILO_HOME) y un remoto Git desnudo en un directorio temporal. */
export async function twoMachines(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo hub "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "hub.git");
  await mkdir(remote);
  git(remote, "init", "-q", "--bare", "-b", "main");
  const a = { NILO_HOME: join(directory, "maquina-a") };
  const b = { NILO_HOME: join(directory, "maquina-b") };
  const idA = (await machineIdentity(a, { host: "servidor-a" })).machine_id;
  const idB = (await machineIdentity(b, { host: "servidor-b" })).machine_id;
  return { directory, remote, a, b, idA, idB };
}

const commits = (env) => Number(git(hubPaths(env).clone, "rev-list", "--count", "HEAD"));

test("crear y unirse: el hub nace en un remoto vacío, una máquina se une a uno con historia y cada una publica su ficha (H1)", async (t) => {
  const { remote, a, b, idA, idB } = await twoMachines(t);
  await assert.rejects(hubJoin({ remote, env: a }), /HUB-REMOTE-EMPTY/);
  const created = await hubInit({ remote, env: a });
  assert.equal(created.status, "created");
  assert.equal(created.sync.pushed, true);
  await assert.rejects(hubInit({ remote, env: b }), /HUB-REMOTE-NOT-EMPTY/);
  await assert.rejects(hubJoin({ remote, env: { ...b, [UNATTENDED_ENV]: "u-1" } }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  const joined = await hubJoin({ remote, env: b });
  assert.equal(joined.status, "joined");
  assert.equal((await readHubFile(b, `nodes/${idA}/card.json`)).machine_id, idA, "B ve la ficha de A");
  await hubSync({ env: a });
  assert.equal((await readHubFile(a, `nodes/${idB}/card.json`)).machine_id, idB, "A ve la de B tras sincronizar");
  await assert.rejects(hubJoin({ remote, env: b }), /HUB-EXISTS/);
});

test("cada máquina sólo escribe sus rutas; lo ajeno o con secretos se rechaza antes de commitear (H1)", async (t) => {
  const { remote, a, b, idA, idB } = await twoMachines(t);
  await hubInit({ remote, env: a });
  await hubJoin({ remote, env: b });
  await writeHubFile(b, "projects/web-b-abc123/card.json", { project_id: "web-b-abc123", machine: idB });
  await hubSync({ env: b });
  await hubSync({ env: a });

  // Lo propio se escribe.
  await writeHubFile(a, `nodes/${idA}/notas.json`, { ok: true });
  await writeHubFile(a, "projects/api-a-def456/card.json", { project_id: "api-a-def456", machine: idA });
  await hubSync({ env: a });
  await writeHubFile(a, "initiatives/api-a-def456.pagos/request/web-b-abc123.json", { objective: "x" });
  // Lo de otro, no: ni su nodo, ni su proyecto, ni su parte, ni el encargo de un coordinador ajeno.
  const before = commits(a);
  for (const path of [`nodes/${idB}/card.json`, "projects/web-b-abc123/card.json", `initiatives/api-a-def456.pagos/parts/${idB}/status.json`,
    "initiatives/web-b-abc123.otra/request/api-a-def456.json", "hub.json", "otra/cosa/x.json", "nodes/../hub.json/x"]) {
    await assert.rejects(writeHubFile(a, path, { mal: true }), /HUB-PATH-FOREIGN/, path);
  }
  // Ni un secreto, tampoco entre comillas de JSON.
  await assert.rejects(writeHubFile(a, `nodes/${idA}/x.json`, { password: "hunter2-muy-larga" }), /HUB-SENSITIVE/);
  await assert.rejects(writeHubFile(a, `nodes/${idA}/x.json`, { url: "postgres://admin:clave@db:5432/app" }), /HUB-SENSITIVE/);
  assert.equal(sensitiveContent(JSON.stringify({ token_created_at: "2026-01-01", accounts: ["claude:cuenta-a"] })), false, "una fecha o un nombre de cuenta no son secretos");
  assert.equal(commits(a), before, "nada rechazado llegó a commitearse");

  // Lo editado a mano en el clon también se comprueba al sincronizar.
  await mkdir(join(hubPaths(a).clone, "nodes", idB), { recursive: true });
  await writeFile(join(hubPaths(a).clone, "nodes", idB, "card.json"), "{\"machine_id\": \"pisado\"}\n");
  await assert.rejects(hubSync({ env: a }), /HUB-SYNC-REFUSED[\s\S]*nodes\/.*card\.json/);
  assert.equal(commits(a), before, "la sincronización rechazada no commitea nada, tampoco lo propio");
  git(hubPaths(a).clone, "checkout", "--", `nodes/${idB}/card.json`);
  const synced = await hubSync({ env: a });
  assert.deepEqual(synced.committed, ["initiatives/api-a-def456.pagos/request/web-b-abc123.json"]);
});

test("dos máquinas que sincronizan a la vez terminan sin conflicto y cada una ve lo de la otra (H1)", async (t) => {
  const { remote, a, b, idA, idB } = await twoMachines(t);
  await hubInit({ remote, env: a });
  await hubJoin({ remote, env: b });
  for (let round = 0; round < 3; round += 1) {
    await writeHubFile(a, `nodes/${idA}/ronda.json`, { round });
    await writeHubFile(b, `nodes/${idB}/ronda.json`, { round });
    const results = await Promise.all([hubSync({ env: a }), hubSync({ env: b })]);
    assert.ok(results.every((result) => result.status === "synced"));
  }
  await hubSync({ env: a });
  await hubSync({ env: b });
  assert.deepEqual(await readHubFile(a, `nodes/${idB}/ronda.json`), { round: 2 });
  assert.deepEqual(await readHubFile(b, `nodes/${idA}/ronda.json`), { round: 2 });
});
